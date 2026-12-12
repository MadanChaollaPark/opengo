import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSgf, serializeSgf } from '../web/js/sgf.mjs';
import { Game, positionSignature } from '../web/js/game.mjs';
import { BLACK, WHITE } from '../web/js/rules.mjs';
import { analysisConfig, analysisSegments, appendReviewComments, biggestSwings, candidateLoss, kataGoKomi, komiNotice, lossClass, reviewContext, reviewSwings } from '../web/js/review.mjs';
import { bindBoardPointer, boardGeometry, boardSvg, placementPreview } from '../web/js/board.mjs';
import { candidatesFor, pvStones } from '../web/js/analysis-board.mjs';

test('fractional SGF komi and prisoner history are translated only in KataGo queries', () => {
  for (const [rules, adjusted] of [['Japanese', 5.5], ['Korean', 5.5], ['Chinese', 6.5]]) {
    const [root] = parseSgf('(;SZ[5]KM[6.25]RU[' + rules + ']AB[ab][ba][cb]AW[bb]PL[B];B[bc];PL[W];C[same segment];PL[B])');
    const game = new Game(root);
    const segments = analysisSegments(game, game.line());
    assert.deepEqual(segments.map(segment => segment.body.komi), [6.5, adjusted, adjusted]);
    assert.ok(segments.every(segment => segment.config.komi === 6.25));
    assert.match(serializeSgf([root]), /KM\[6\.25\]/);
  }
  const [root] = parseSgf('(;SZ[5]KM[6.25]RU[Japanese]AW[ab][ba][cb]AB[bb]PL[W];W[bc];PL[B])');
  const game = new Game(root);
  assert.deepEqual(analysisSegments(game, game.line()).map(segment => segment.body.komi), [6.5, 7.5]);
  assert.equal(kataGoKomi(-6.25), -6.5);
  assert.equal(komiNotice(6.25), 'KataGo uses komi 6.5 (SGF: 6.25).');
  assert.equal(komiNotice(6.5), '');
});

test('coordinates fit a compact 19×19 board and can be forced on a smaller board', () => {
  const game = new Game(parseSgf('(;SZ[19])')[0]);
  const view = { position: game.position(), node: game.root, settings: { coordinates: true } };
  assert.doesNotMatch(boardSvg(view, 330, 330), />A<\/text>/);
  assert.match(boardSvg(view, 363, 363), />A<\/text>/);
  view.settings.forceCoordinates = true;
  assert.match(boardSvg(view, 330, 330), /font-size="9"[^>]*>A<\/text>/);
  view.settings.coordinates = false;
  assert.doesNotMatch(boardSvg(view, 390, 390), />A<\/text>/);
});

const evaluate = (winrate, move = 'D4') => ({ rootInfo: { winrate }, moveInfos: [{ order: 1, move: 'pass' }, { order: 0, move }] });

test('analysis rejects illegal recorded moves while the editor can replay them', () => {
  const [root] = parseSgf('(;SZ[9];B[dd];W[dd]KO[]MN[17])');
  const game = new Game(root);
  const line = game.line();
  assert.equal(analysisSegments(game, line.slice(0, -1))[0].body.moves.length, 1);
  assert.equal(game.position(line.at(-1).id).moveNumber, 17);
  assert.throws(() => analysisSegments(game, line), /Move 17 is illegal: Intersection is occupied/);
  const [suicide] = parseSgf('(;SZ[5]RU[New Zealand]AB[ba][ab][cb][bc]PL[W];W[bb])');
  const nz = new Game(suicide);
  assert.throws(() => analysisSegments(nz, nz.line()), /Single-stone suicide/);
});

test('review finds the largest swings and converts Black-perspective rates to the mover perspective', () => {
  const [root] = parseSgf('(;SZ[9];B[aa];W[bb];B[cc];W[dd];B[])');
  const game = new Game(root);
  const line = game.line();
  const rates = [.5, .3, .6, .65, .35, .3];
  const results = new Map(line.map((node, i) => [node.id, evaluate(rates[i])]));
  const swings = reviewSwings(line, results, 9, 9);
  assert.equal(swings[0].played, 'A9');
  assert.equal(swings[0].best, 'D4');
  assert.equal(swings[1].color, WHITE);
  assert.ok(Math.abs(swings[1].change + 30) < 1e-8);
  assert.ok(Math.abs(swings[3].change - 30) < 1e-8);
  assert.equal(swings[4].played, 'pass');
  assert.deepEqual(biggestSwings(swings).map(item => item.number).sort((a, b) => a - b), [1, 2, 4]);
  assert.deepEqual([0, 3, 8, 15].map(lossClass), ['', 'inaccuracy', 'mistake', 'blunder']);
  assert.equal(candidateLoss({ winrate: .5 }, { winrate: .25 }, WHITE), 25);
  assert.equal(candidateLoss({ winrate: .25 }, { winrate: .5 }, BLACK), 25);
});

test('review respects setup boundaries, handicap, pass, explicit player, and metadata', () => {
  const [root] = parseSgf('(;SZ[9:7]AB[ab:ac]HA[2]KM[7.5]RU[Chinese];W[dd];C[analysis at the same position];AE[ab]AW[ef]PL[W];W[];B[ee])');
  const game = new Game(root);
  const line = game.line();
  const [opening, afterSetup] = analysisSegments(game, line);
  assert.deepEqual(opening.body, { boardXSize: 9, boardYSize: 7, initialStones: [['B', 'A6'], ['B', 'A5']],
    initialPlayer: 'W', moves: [['W', 'D4']], rules: 'chinese', komi: 7.5 });
  assert.deepEqual(opening.targets.get(1), [line[1].id, line[2].id]);
  assert.deepEqual(afterSetup.body.initialStones, [['B', 'A5'], ['W', 'D4'], ['W', 'E2']]);
  assert.equal(afterSetup.body.initialPlayer, 'W');
  assert.deepEqual(afterSetup.targets.get(0), [line[3].id]);
  assert.deepEqual(afterSetup.body.moves, [['W', 'pass'], ['B', 'E3']]);
  const results = new Map([[line[2].id, evaluate(.75)], [line[3].id, evaluate(.5)], [line[4].id, evaluate(.55)]]);
  const [swing] = reviewSwings(line, results, 9, 7);
  assert.equal(swing.number, 2);
  assert.equal(swing.played, 'pass');
  assert.ok(Math.abs(swing.loss - 5) < 1e-8);
});

test('a move on the root gets an explicit before-move baseline', () => {
  const [root] = parseSgf('(;SZ[9]W[cc])');
  const game = new Game(root);
  const [segment] = analysisSegments(game, game.line());
  assert.equal(segment.body.initialPlayer, 'W');
  assert.deepEqual(segment.targets.get(0), ['before-' + root.id]);
  const [swing] = reviewSwings(game.line(), new Map([['before-' + root.id, evaluate(.5)], [root.id, evaluate(.75)]]), 9, 9);
  assert.equal(swing.loss, 25);
});

test('rectangular board geometry and SVG export include editable markup', () => {
  const [root] = parseSgf('(;SZ[9:7]AB[aa][bb]LB[aa:<&>]AR[aa:cc]TR[bb]SQ[dd]CR[ee]MA[ff]DD[gg]TW[ab]TB[bc])');
  const game = new Game(root);
  const geometry = boardGeometry(9, 7, 640, 480, true);
  assert.equal(geometry.hit(...geometry.xy(15)), 15);
  assert.equal(geometry.hit(0, 0), null);
  const svg = boardSvg({ position: game.position(), node: root, settings: { coordinates: true, moveNumbers: 'none' } }, 640, 480);
  assert.match(svg, /^<svg /);
  assert.match(svg, /<radialGradient/);
  assert.match(svg, /&lt;&amp;&gt;/);
  assert.match(svg, /<\/svg>$/);
});

test('the board previews the same intersection that a click plays and clears on exit', () => {
  const canvas = Object.assign(new EventTarget(), {
    getBoundingClientRect: () => ({ left: 30, top: 15 }),
  });
  const geometry = boardGeometry(19, 19, 600, 600, true);
  const hovered = [];
  const clicked = [];
  bindBoardPointer(canvas, () => geometry, point => hovered.push(point), point => clicked.push(point));
  const [x, y] = geometry.xy(39);
  const event = (type, clientX, clientY, pointerType = 'mouse') =>
    Object.assign(new Event(type), { clientX, clientY, pointerType });

  canvas.dispatchEvent(event('pointerenter', x + 30, y + 15));
  canvas.dispatchEvent(event('click', x + 30, y + 15));
  canvas.dispatchEvent(event('pointermove', x + 30, y + 15, 'touch'));
  canvas.dispatchEvent(event('pointermove', 30, 15));
  canvas.dispatchEvent(event('pointerleave'));
  assert.deepEqual(hovered, [39, null, null]);
  assert.deepEqual(clicked, [39]);
});

test('a placement preview draws the next stone only on a legal intersection', () => {
  const [root] = parseSgf('(;SZ[9]AB[ab][ba]PL[W])');
  const position = new Game(root).position();
  assert.equal(placementPreview(position, 0), undefined);
  assert.equal(placementPreview(position, 1), undefined);
  assert.equal(placementPreview(position, null), undefined);
  const point = 40;
  const hover = placementPreview(position, point);
  assert.equal(hover.color, position.next);
  assert.equal(position.stones[point], 0);
  const svg = boardSvg({ position, node: root, settings: { coordinates: true }, hover }, 450, 450);
  assert.match(svg, /fill="url\(#white\)"[^>]+opacity="0\.58"/);
});

test('candidate circles hide their labels when the board intersections are too small', () => {
  const game = new Game(parseSgf('(;SZ[19])')[0]);
  const view = { position: game.position(), node: game.root, settings: { coordinates: true },
    candidates: [{ point: 69, best: true, fill: '#2566a1', rate: '64.2%', visits: '500', score: 'B+9.2' }] };
  const narrow = boardSvg(view, 330, 330);
  assert.match(narrow, /#2566a1/);
  assert.match(narrow, /fill="none" stroke="#a8e0ff"/);
  assert.doesNotMatch(narrow, />64(?:\.2)?%</);
  const compact = boardSvg(view, 363, 363);
  assert.match(compact, />64%</);
  assert.doesNotMatch(compact, />500</);
  for (const [mode, expected] of [[undefined, ['64%', '500']], ['winrate', ['64%']],
    ['winrate+visits', ['64%', '500']], ['winrate+score', ['64%', 'B+9.2']], ['score', ['B+9.2']]]) {
    const svg = boardSvg({ ...view, settings: { ...view.settings, candidateLabels: mode } }, 519, 519);
    assert.deepEqual([...svg.matchAll(/>(64%|500|B\+9\.2)</g)].map(match => match[1]), expected);
  }
  const large = boardSvg(view, 1100, 1100);
  assert.match(large, />64\.2%</);
  assert.match(large, />500</);
});

test('a completed review remains stable when later live results arrive for the same nodes', async () => {
  const oldDocument = globalThis.document;
  globalThis.document = { getElementById: () => ({ addEventListener() {} }) };
  let Analysis;
  try { ({ Analysis } = await import('../web/js/analysis-ui.mjs')); }
  finally { globalThis.document = oldDocument; }
  const game = new Game(parseSgf('(;SZ[9];B[aa])')[0]);
  const line = game.line();
  const controller = Object.assign(Object.create(Analysis.prototype), {
    defaults: {}, jobs: new Map(), liveResults: new WeakMap(), signatures: new WeakMap(),
    reviews: new WeakMap(), activeReviews: new Map(), imported: new WeakMap(), redraw() {},
  });
  const config = analysisConfig(game);
  const review = { config, ids: line.map(node => node.id), completed: 0, total: 2, results: new Map() };
  controller.activeReviews.set(game, review);
  controller.reviews.set(game, new Map([[controller.lineKey(game, line), review]]));
  const signatures = new Map(line.map(node => [node.id, controller.signature(game, node.id, config)]));
  for (const [jobId, run] of [['review', review], ['live', null]]) {
    controller.jobs.set(jobId, { game, config, review: run, signatures,
      pending: new Set([0, 1]), targets: new Map(line.map((node, i) => [i, [node.id]])) });
    controller.receive({ ...evaluate(.5), id: jobId, turnNumber: 0, isDuringSearch: false });
    controller.receive({ ...evaluate(run ? .65 : .35), id: jobId, turnNumber: 1, isDuringSearch: false });
  }
  assert.equal(controller.results(game).get(line[1].id).rootInfo.winrate, .35);
  assert.equal(controller.snapshot(game, line).results.get(line[1].id).rootInfo.winrate, .65);
  assert.equal(controller.snapshot(game, line).major[0].change, 15);
});

test('review coverage follows valid results on the selected line after edits', async t => {
  const { Analysis } = await import('../web/js/analysis-ui.mjs');
  const cases = [
    { name: 'root setup edit', change: ({ game }) => game.setProperties(game.root.id, { AB: ['bb', 'cc'] }),
      covered: 0, stale: true, swings: [] },
    { name: 'move edit', change: ({ game, reviewed }) => game.setProperties(reviewed.id, { W: ['df'] }),
      covered: 2, stale: true, swings: [1] },
    { name: 'select sibling', change: ({ game, sibling }) => game.jump(sibling.id),
      covered: 2, fork: true, swings: [1] },
    { name: 'delete reviewed branch', change: ({ game, reviewed, sibling }) => {
      game.jump(reviewed.id);
      game.removeBranch();
      game.jump(sibling.id);
    }, covered: 2, fork: true, swings: [1] },
    { name: 'delete reviewed branch with matching branch-local rules and komi', before: ({ game, reviewed, sibling }) => {
      game.setProperties(game.root.id, { RU: undefined, KM: undefined });
      for (const tip of [reviewed, sibling]) game.setProperties(tip.id, { RU: ['Chinese'], KM: ['7.5'] });
    }, change: ({ game, reviewed, sibling }) => {
      game.jump(reviewed.id);
      game.removeBranch();
      game.jump(sibling.id);
    }, covered: 2, fork: true, swings: [1] },
    { name: 'promote reviewed branch', before: ({ game, sibling }) => game.jump(sibling.id),
      change: ({ game }) => game.promote(), covered: 4, swings: [1, 2, 3] },
    { name: 'komi change', change: ({ game }) => game.setProperties(game.root.id, { KM: ['7.5'] }),
      covered: 0, stale: true, swings: [] },
    { name: 'rules change', change: ({ game }) => game.setProperties(game.root.id, { RU: ['Chinese'] }),
      covered: 0, stale: true, swings: [] },
    { name: 'extend reviewed leaf', change: ({ game }) => {
      game.jump(game.line().at(-1).id);
      game.addBranch(parseSgf('(;W[ee])')[0], false);
    }, covered: 4, total: 5, swings: [1, 2, 3], remaining: [4] },
    { name: 'stop partial review', turns: [0, 1], covered: 2, swings: [1], remaining: [2, 3] },
    { name: 'stop before first result', turns: [], covered: 0, swings: [] },
  ];
  for (const { name, before, change, turns, covered, stale = false, fork = false, total = 4, swings, remaining } of cases) {
    await t.test(name, () => {
      const game = new Game(parseSgf('(;SZ[9]RU[Japanese]KM[6.5]AB[bb];B[dd](;W[cc];B[ff])(;W[gg];B[hh]))')[0]);
      const [, shared, reviewed] = game.line();
      const data = { game, reviewed, sibling: shared.children[1] };
      const controller = Object.assign(Object.create(Analysis.prototype), {
        defaults: {}, jobs: new Map(), liveResults: new WeakMap(), signatures: new WeakMap(),
        reviews: new WeakMap(), activeReviews: new Map(), imported: new WeakMap(),
        validated: new WeakMap(), reviewLines: new WeakMap(), online: true, status: { engine: 'ready' },
        prefix: 'test', serial: 0, redraw() {}, options: () => ({}), submit() {}, terminate() {},
      });
      before?.(data);
      controller.startReview(game);
      const [[id, job]] = controller.jobs;
      for (const turnNumber of turns ?? [...job.pending]) {
        controller.receive({ ...evaluate(.5 + turnNumber / 100), id, turnNumber, isDuringSearch: false });
      }
      if (turns) controller.stopReview('', game);
      change?.(data);
      const line = game.line();
      const snapshot = controller.snapshot(game, line);
      assert.equal(snapshot.covered, covered);
      assert.equal(snapshot.total, total);
      assert.equal(snapshot.complete, covered === total);
      assert.equal(snapshot.stale, stale);
      assert.equal(snapshot.branch, fork ? shared.id : undefined);
      assert.deepEqual(snapshot.major.map(swing => swing.number), swings);
      assert.deepEqual([...snapshot.results.keys()].filter(Number.isInteger), line.slice(0, covered).map(node => node.id));
      if (remaining) {
        controller.startReview(game, { remaining: true });
        const [[id, job]] = controller.jobs;
        assert.deepEqual([...job.pending], remaining);
        for (const turnNumber of remaining) {
          controller.receive({ ...evaluate(.5 + turnNumber / 100), id, turnNumber, isDuringSearch: false });
        }
        assert.equal(controller.snapshot(game, line).complete, true);
      }
    });
  }
});

test('late game info applies to every evaluated position on the reviewed variation', async () => {
  const oldDocument = globalThis.document;
  globalThis.document = { getElementById: () => ({ addEventListener() {} }) };
  let Analysis;
  try { ({ Analysis } = await import('../web/js/analysis-ui.mjs')); }
  finally { globalThis.document = oldDocument; }
  const [root] = parseSgf('(;FF[4]GM[1]SZ[9];B[dd](;W[ee]GN[Late]KM[6.5]RU[Chinese];B[cc];W[ff])(;W[gg]GN[Other]KM[7.5]RU[Japanese]))');
  const game = new Game(root);
  const line = game.line();
  const controller = Object.assign(Object.create(Analysis.prototype), {
    defaults: { rules: 'korean', komi: 3.5 }, jobs: new Map(), liveResults: new WeakMap(), signatures: new WeakMap(),
    reviews: new WeakMap(), activeReviews: new Map(), imported: new WeakMap(), validated: new WeakMap(),
    online: true, status: { engine: 'ready' }, prefix: 'test', serial: 0, redraw() {}, options: () => ({}), submit() {},
  });
  controller.startReview(game);
  const [[id, job]] = controller.jobs;
  assert.deepEqual([job.body.rules, job.body.komi], ['chinese', 6.5]);
  assert.deepEqual([...job.pending], [0, 1, 2, 3, 4]);
  for (const [turnNumber, winrate] of [.5, .55, .7, .8, .4].entries()) {
    controller.receive({ ...evaluate(winrate), id, turnNumber, isDuringSearch: false });
  }
  const snapshot = controller.snapshot(game, line);
  assert.deepEqual([...snapshot.results.keys()], line.map(node => node.id));
  assert.equal(snapshot.major.length, 3);
  game.jump(line[1].children[1].id);
  assert.deepEqual(analysisConfig(game), { rules: 'japanese', komi: 7.5 });
  assert.equal(controller.validResults(game, job.review).size, 5);
  game.setProperties(line[2].id, { KM: ['7.5'] });
  assert.equal(controller.validResults(game, job.review).size, 0);
});

test('fork markers require divergence before the end of the reviewed line', () => {
  const game = new Game(parseSgf('(;SZ[9];B[dd](;W[ee];B[cc])(;W[ff]))')[0]);
  const reviewed = game.line();
  game.jump(reviewed.at(-1).id);
  game.entry(game.position(), null);
  assert.deepEqual(reviewContext(game.line(), reviewed), { line: reviewed, prefix: 4, branch: undefined });
  assert.deepEqual(reviewContext(reviewed.slice(0, 2), reviewed), { line: reviewed, prefix: 2, branch: undefined });
  game.jump(reviewed[1].children[1].id);
  assert.deepEqual(reviewContext(game.line(), reviewed), { line: reviewed, prefix: 2, branch: reviewed[1].id });
});

test('the last rejected job clears the active review and leaves an actionable error', async () => {
  const oldDocument = globalThis.document;
  globalThis.document = { getElementById: () => ({ addEventListener() {} }) };
  let Analysis;
  try { ({ Analysis } = await import('../web/js/analysis-ui.mjs')); }
  finally { globalThis.document = oldDocument; }
  const game = new Game(parseSgf('(;SZ[9])')[0]);
  const controller = Object.assign(Object.create(Analysis.prototype), {
    jobs: new Map(), activeReviews: new Map(), redraw() {},
  });
  const review = { completed: 0, total: 1 };
  controller.activeReviews.set(game, review);
  controller.jobs.set('review', { game, review, segmentNumber: 1 });
  controller.fail('review', 'KataGo rejected this query.');
  assert.equal(controller.jobs.size, 0);
  assert.equal(controller.activeReviews.size, 0);
  assert.equal(review.failedSegment, 1);
  assert.match(review.error, /segment 1.*rejected this query.*retry/i);
});

test('same-color moves get a correct analysis baseline and candidate point loss uses the mover perspective', () => {
  const [root] = parseSgf('(;SZ[9];B[aa];B[cc])');
  const game = new Game(root);
  const [, first, second] = game.line();
  const [opening, continuation] = analysisSegments(game, game.line());
  assert.deepEqual(opening.targets.get(1), [first.id]);
  assert.equal(continuation.body.initialPlayer, 'B');
  assert.deepEqual(continuation.body.initialStones, [['B', 'A9']]);
  assert.deepEqual(continuation.targets.get(0), ['before-' + second.id]);
  assert.equal(candidateLoss({ scoreLead: 2 }, { scoreLead: -1 }, WHITE, 'scoreLead'), 3);
});

test('candidate labels show the mover win rate and point loss, and PV numbers count passes', () => {
  const [root] = parseSgf('(;SZ[9]AB[bb]PL[W])');
  const position = new Game(root).position();
  const result = { moveInfos: [
    { order: 0, move: 'B8', winrate: .8, scoreLead: 10, visits: 300 },
    { order: 1, move: 'C7', winrate: .3, scoreLead: -5, visits: 1400 },
    { order: 2, move: 'pass', winrate: .5, scoreLead: 1, visits: 7 },
  ] };
  const [best, pass] = candidatesFor(result, position, 2);
  assert.deepEqual([best.best, best.point, best.rate, best.visits], [true, 20, '70.0%', '1.4k']);
  assert.deepEqual([pass.best, pass.point, pass.loss], [false, null, 6]);
  assert.deepEqual(pvStones(['C7', 'pass', 'C6'], position, {}), [
    { point: 20, color: WHITE, number: 1 }, { point: 29, color: WHITE, number: 3 },
  ]);
});

test('Fox komi is normalized for analysis while its raw property survives SGF export', () => {
  const games = parseSgf('(;AP[GNU Go:3.8][foxwq]RU[Chinese]KM[375])(;AP[foxwq]RU[Japanese]KM[650])(;RU[Japanese]KM[65])');
  assert.deepEqual(games.map(root => analysisConfig(new Game(root)).komi), [7.5, 6.5, 65]);
  assert.match(serializeSgf(games), /KM\[375\]/);
});

test('before-move cache keys survive changes to the played point, but include rules and setup', () => {
  const [root] = parseSgf('(;SZ[9];B[aa]AB[cc]C[Original])');
  const game = new Game(root);
  const [, node] = game.line();
  const config = { rules: 'japanese', komi: 6.5 };
  const before = positionSignature(game, node, config, true);
  const after = positionSignature(game, node, config);
  game.setProperties(node.id, { B: ['bb'], C: ['Edited'] });
  assert.equal(positionSignature(game, node, config, true), before);
  assert.notEqual(positionSignature(game, node, config), after);
  assert.notEqual(positionSignature(game, node, { ...config, komi: 7.5 }, true), before);
  game.setProperties(node.id, { AB: ['dd'] });
  assert.notEqual(positionSignature(game, node, config, true), before);
});

test('SGF review comments use final Black-perspective results and preserve authored text and original tree', () => {
  const [root] = parseSgf('(;C[First\\] line\nSecond line];B[aa])');
  const results = new Map([
    [root.id, { ...evaluate(.4), rootInfo: { winrate: .4, scoreLead: -3.2, visits: 500 } }],
    [root.children[0].id, { ...evaluate(.3), isDuringSearch: true }],
  ]);
  const decorated = appendReviewComments(root, results);
  assert.equal(root.props.C[0], 'First] line\nSecond line');
  assert.equal(decorated.children[0].props.C, undefined);
  const [reopened] = parseSgf(serializeSgf([decorated]));
  assert.equal(reopened.props.C[0], 'First] line\nSecond line\n\n[GoBan Studio KataGo] Black win 40.0% · score W+3.2 · best D4 · 500 visits');
  assert.deepEqual(appendReviewComments(decorated, results).props.C, decorated.props.C);
});

test('legacy SGF review properties restore the reviewed line and mover score swings', async () => {
  const { readReview } = await import('../web/js/review.mjs');
  const sgf = '(;SZ[9]C[Authored]GBW[0.500000:0.000:50:G3];B[cc]GBW[0.4:-3:50:G3]' +
    '(;W[dd]GBW[0.6:2:50:G3];B[gg]GBW[0.65:3:50:G3]GBT[1])(;W[ee]N[Fork]))';
  const restored = new Game(parseSgf(sgf)[0]);
  const review = readReview(restored);
  const reviewed = restored.path(review.tip);
  assert.equal(restored.root.props.C[0], 'Authored');
  assert.equal(review.results.size, 4);
  const swings = reviewSwings(reviewed, review.results, 9, 9);
  assert.deepEqual(swings.map(swing => [swing.change, swing.scoreChange, swing.best]), [[-10, -3, 'G3'], [-20, -5, 'G3'], [5, 1, 'G3']]);
  restored.jump(reviewed[1].children[1].id);
  assert.deepEqual(reviewContext(restored.line(), reviewed), { line: reviewed, prefix: 2, branch: reviewed[1].id });
});

test('a PV creates an undoable variation with passes and rejects an illegal continuation', async () => {
  const { pvBranch } = await import('../web/js/analysis-board.mjs');
  const game = new Game(parseSgf('(;SZ[9];B[dd])')[0]);
  const options = {};
  assert.match(pvBranch(['C7', 'C7'], game.position(), options).error, /occupied/);
  const { root } = pvBranch(['C7', 'pass', 'G3'], game.position(), options);
  game.addBranch(root, false);
  assert.equal(game.root.children.length, 2);
  assert.deepEqual(game.line().slice(1).map(node => node.props), [{ B: ['cc'] }, { W: [''] }, { B: ['gg'] }]);
  game.navigate(1);
  assert.equal(game.position().pass, true);
  assert.equal(game.undo(), true);
  assert.equal(game.root.children.length, 1);
});

test('named node picker enumerates the root and all variations with displayed move numbers', async () => {
  const { namedNodes } = await import('../web/js/game.mjs');
  const game = new Game(parseSgf('(;SZ[9]N[Opening];B[cc](;W[dd]MN[17]N[Main])(;W[ee]N[Side];C[Comment only]))')[0]);
  assert.deepEqual(namedNodes(game.root).map(({ name, count, row }) => [name, count, row]),
    [['Opening', 0, 0], ['Main', 17, 0], ['Side', 2, 1]]);
});

test('an alternative to a root move preserves metadata and the original continuation', async () => {
  const { pvBranch } = await import('../web/js/analysis-board.mjs');
  const { emptyPosition } = await import('../web/js/rules.mjs');
  const game = new Game(parseSgf('(;FF[4]SZ[9]GN[Example]B[dd]N[Original];W[cc])')[0]);
  const original = game.root;
  const { root } = pvBranch(['G3'], emptyPosition(9, 9), {});
  game.addRootVariation(root, ['FF', 'SZ', 'GN']);
  assert.equal(game.root.props.GN[0], 'Example');
  assert.equal(game.root.children[0], original);
  assert.equal(original.props.N[0], 'Original');
  assert.equal(game.position().moveCount, 1);
  assert.equal(game.undo(), true);
  assert.match(serializeSgf([game.root]), /GN\[Example\]B\[dd\]/);
});

test('reconnect submits only pending turns under the original segment id', async () => {
  const oldDocument = globalThis.document;
  globalThis.document = { getElementById: () => ({ addEventListener() {} }) };
  let Analysis;
  try { ({ Analysis } = await import('../web/js/analysis-ui.mjs')); }
  finally { globalThis.document = oldDocument; }
  const review = { completed: 1, total: 3 };
  const job = { review, body: { id: 'segment' }, pending: new Set([1, 2]), retryAt: 0 };
  const requests = [];
  const savedFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    requests.push([url, JSON.parse(options.body)]);
    return Response.json({ ok: true });
  };
  try {
    const controller = Object.assign(Object.create(Analysis.prototype), {
      jobs: new Map([['segment', job]]), online: false, status: { engine: 'ready' },
    });
    controller.resumeReviews();
    assert.deepEqual(requests, []);
    controller.online = true;
    controller.resumeReviews();
    controller.resumeReviews();
    await Promise.resolve();
    assert.deepEqual(requests, [['/api/analyze', { id: 'segment', analyzeTurns: [1, 2] }]]);
    assert.equal(review.completed, 1);
  } finally { globalThis.fetch = savedFetch; }
});

test('independent branch contexts and setup boundaries survive SGF review round-trip', async () => {
  const makeController = async () => {
    const oldDocument = globalThis.document;
    globalThis.document = { getElementById: () => ({ addEventListener() {} }) };
    let Analysis;
    try { ({ Analysis } = await import('../web/js/analysis-ui.mjs')); }
    finally { globalThis.document = oldDocument; }
    return Object.assign(Object.create(Analysis.prototype), {
      defaults: {}, jobs: new Map(), liveResults: new WeakMap(), signatures: new WeakMap(),
      reviews: new WeakMap(), activeReviews: new Map(), imported: new WeakMap(),
      validated: new WeakMap(), reviewLines: new WeakMap(), online: true, status: { engine: 'ready' },
      prefix: 'test', serial: 0, redraw() {}, options: () => ({}), submit() {},
    });
  };
  function reviewLine(controller, game, rate) {
    controller.startReview(game);
    while (controller.jobs.size) {
      const [id, job] = controller.jobs.entries().next().value;
      for (const turnNumber of [...job.pending]) {
        controller.receive({ id, turnNumber, isDuringSearch: false,
          rootInfo: { winrate: rate + turnNumber / 100, scoreLead: 2, visits: 20 }, moveInfos: [] });
      }
    }
  }
  const game = new Game(parseSgf('(;SZ[9];B[dd](;W[ee]RU[Chinese]KM[0.5];B[ff])(;W[cc]AW[aa]RU[Japanese]KM[18.5];B[gg]))')[0]);
  const controller = await makeController();
  reviewLine(controller, game, .7);
  game.jump(game.line()[1].children[1].id);
  reviewLine(controller, game, .2);
  const sgf = serializeSgf([controller.reviewRoot(game)]);
  assert.equal((sgf.match(/GBT\[/g) ?? []).length, 2);
  const restored = new Game(parseSgf(sgf)[0]);
  const reloaded = await makeController();
  reloaded.track(restored);
  const rootWinrate = () => reloaded.snapshot(restored, restored.line()).results.get(restored.root.id)?.rootInfo.winrate;
  assert.equal(restored.root.props.GBW.length, 2);
  assert.equal(rootWinrate(), .7);
  const [, shared, first] = restored.line();
  restored.jump(shared.children[1].id);
  assert.equal(rootWinrate(), .2);
  restored.jump(first.id);
  restored.setProperties(first.id, { KM: ['5.5'] });
  assert.equal(reloaded.snapshot(restored, restored.line()).stale, true);
  assert.equal(rootWinrate(), undefined);
  const afterEditReload = new Game(parseSgf(serializeSgf([reloaded.reviewRoot(restored)]))[0]);
  reloaded.track(afterEditReload);
  assert.equal(reloaded.snapshot(afterEditReload, afterEditReload.line()).stale, true);
  restored.undo();
  assert.equal(rootWinrate(), .7);
});

test('graph skips notes while keeping moves, passes and setup positions', async () => {
  const { graphPositions } = await import('../web/js/graph.mjs');
  const game = new Game(parseSgf('(;SZ[9];C[Opening note];B[dd];N[Note];W[]MN[12];AW[aa];C[Setup note];B[ee])')[0]);
  const line = game.line();
  const { points, byId } = graphPositions(line, game.size);
  assert.deepEqual(points.map(node => node.number), [0, 1, 12, 12, 13]);
  assert.deepEqual(points.map(node => node.id), [0, 2, 4, 5, 7].map(index => line[index].id));
  assert.deepEqual([1, 3, 6].map(index => byId.get(line[index].id)), [0, 2, 5].map(index => line[index].id));
});

test('the missing turn watchdog expires even if later turns complete', async t => {
  const oldDocument = globalThis.document;
  globalThis.document = { getElementById: () => ({ addEventListener() {} }) };
  let Analysis;
  try { ({ Analysis } = await import('../web/js/analysis-ui.mjs')); }
  finally { globalThis.document = oldDocument; }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const game = new Game();
  const terminated = [];
  const controller = Object.assign(Object.create(Analysis.prototype), {
    defaults: {}, jobs: new Map(), activeReviews: new Map(), online: true, status: { engine: 'ready' },
    terminate: id => terminated.push(id), redraw() {},
  });
  const review = { completed: 0, total: 3, results: new Map() };
  const job = { game, review, config: {}, segmentNumber: 1, pending: new Set([5, 6, 7]),
    targets: new Map([[7, []]]), signatures: new Map() };
  controller.activeReviews.set(game, review);
  controller.jobs.set('watch', job);
  controller.watchTurn('watch', job);
  t.mock.timers.tick(90000);
  controller.receive({ id: 'watch', turnNumber: 7, isDuringSearch: false });
  t.mock.timers.tick(30000);
  assert.match(review.error, /turn 5.*timeout/);
  assert.deepEqual(terminated, ['watch']);
  assert.equal(controller.jobs.size, 0);
});

test('offline estimate uses Black perspective, signed influence, komi and prisoners', async () => {
  const { influenceEstimate } = await import('../web/js/scoring.mjs');
  const game = new Game(parseSgf('(;SZ[9]AB[bb]AW[hh])')[0]);
  const position = game.position();
  position.captures[BLACK] = 3;
  const { ownership, scoreLead } = influenceEstimate(position, { rules: 'japanese', komi: 6.5 });
  assert.equal(ownership.length, 81);
  assert.ok(ownership[11] > 0 && ownership[70] < 0);
  assert.equal(scoreLead, -3.5);
  assert.equal(influenceEstimate(position, { rules: 'chinese', komi: 6.5 }).scoreLead, -6.5);
});

test('Quick caps only the game review budget and respects smaller custom settings', async () => {
  const { reviewBudget, reviewTime } = await import('../web/js/review.mjs');
  assert.equal(reviewBudget({}, {}).visits, 125);
  assert.equal(reviewBudget({ reviewSpeed: 'quick' }, { maxVisits: 300 }).visits, 24);
  assert.equal(reviewBudget({ reviewSpeed: 'quick', visits: 10 }, {}).visits, 10);
  assert.equal(reviewBudget({ reviewSpeed: 'standard', visits: 400 }, {}).visits, 400);
  assert.deepEqual([.4, 12, 60, 62.8].map(reviewTime), ['1s', '12s', '1m', '1m 3s']);
});

test('a cancelled Quick review survives reopening, resumes missing turns and can be deepened', async () => {
  const previousDocument = globalThis.document;
  globalThis.document = { getElementById: () => ({ addEventListener() {} }) };
  let Analysis;
  try { ({ Analysis } = await import('../web/js/analysis-ui.mjs')); }
  finally { globalThis.document = previousDocument; }
  const options = { reviewSpeed: 'quick', visits: 155 };
  const create = () => Object.assign(Object.create(Analysis.prototype), {
    defaults: {}, jobs: new Map(), liveResults: new WeakMap(), signatures: new WeakMap(),
    reviews: new WeakMap(), activeReviews: new Map(), imported: new WeakMap(), savedReviews: new WeakMap(),
    validated: new WeakMap(), reviewLines: new WeakMap(), online: true, status: { engine: 'ready' },
    prefix: 'test', serial: 0, redraw() {}, options: () => options, submit() {}, terminate() {},
  });
  const game = new Game(parseSgf('(;SZ[9];B[dd];W[gg];B[gd];W[dg])')[0]);
  const first = create();
  first.startReview(game);
  const [[id, job]] = first.jobs;
  assert.equal(job.body.maxVisits, 24);
  first.startReview(game);
  assert.equal(first.jobs.size, 1);
  const final = (id, turnNumber) => ({ id, turnNumber, isDuringSearch: false,
    rootInfo: { visits: 26, scoreLead: 0, winrate: .5 }, moveInfos: [] });
  for (const turn of [3, 0, 1]) first.receive(final(id, turn));
  first.receive({ ...final(id, 4), isDuringSearch: true });
  first.stopReview('', game);
  first.receive(final(id, 2));
  assert.equal(first.reviewVersion(game), 1);
  const saved = serializeSgf([first.reviewRoot(game)]);
  const reopened = new Game(parseSgf(saved)[0]);
  const next = create();
  next.track(reopened);
  assert.equal(next.snapshot(reopened, reopened.line()).covered, 3);
  next.startReview(reopened, { remaining: true });
  const [[resumeId, resume]] = next.jobs;
  assert.deepEqual([...resume.pending], [2, 4]);
  for (const turn of [4, 2]) next.receive(final(resumeId, turn));
  assert.equal(next.snapshot(reopened, reopened.line()).complete, true);
  options.reviewSpeed = 'standard';
  next.startReview(reopened, { remaining: true });
  const [[, deeper]] = next.jobs;
  assert.deepEqual([...deeper.pending], [0, 1, 2, 3, 4]);
  assert.equal(deeper.body.maxVisits, 155);
  next.stopReview('', reopened);
  assert.equal(next.snapshot(reopened, reopened.line()).complete, true);
});

test('reviews queued during startup preserve depth, send once, cancel locally and stop on setup errors', async () => {
  const previousDocument = globalThis.document;
  globalThis.document = { getElementById: () => ({ addEventListener() {} }) };
  let Analysis;
  try { ({ Analysis } = await import('../web/js/analysis-ui.mjs')); }
  finally { globalThis.document = previousDocument; }
  const submissions = [], terminations = [];
  const controller = Object.assign(Object.create(Analysis.prototype), {
    defaults: {}, jobs: new Map(), liveResults: new WeakMap(), signatures: new WeakMap(),
    reviews: new WeakMap(), activeReviews: new Map(), imported: new WeakMap(), savedReviews: new WeakMap(),
    validated: new WeakMap(), reviewLines: new WeakMap(), online: true, status: { engine: 'starting' },
    prefix: 'test', serial: 0, redraw() {}, options: () => ({ visits: 125 }),
    submit(id, job) { job.retryAt = undefined; submissions.push(job.body); },
    terminate(id) { terminations.push(id); },
  });
  const create = () => new Game(parseSgf('(;SZ[9];B[dd];W[gg])')[0]);
  const game = create(), cancel = create();
  controller.startReview(game, { speed: 'quick' });
  controller.startReview(game);
  controller.startReview(cancel);
  assert.equal(controller.snapshot(game, game.line()).paused, true);
  assert.equal(controller.jobs.size, 2);
  controller.stopReview('', cancel);
  controller.resumeReviews();
  assert.equal(submissions.length, 0);
  assert.equal(terminations.length, 0);
  controller.status.engine = 'ready';
  controller.resumeReviews();
  controller.resumeReviews();
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0].maxVisits, 24);
  controller.stopReview('', game);
  assert.equal(terminations.length, 1);
  controller.status.engine = 'starting';
  controller.startReview(cancel);
  controller.status.engine = 'error';
  controller.resumeReviews();
  assert.equal(controller.activeReviews.size, 0);
  assert.equal(controller.jobs.size, 0);
  assert.match(controller.snapshot(cancel, cancel.line()).record.error, /could not start/);
  assert.equal(terminations.length, 1);
  assert.equal(controller.canReview, false);
});
