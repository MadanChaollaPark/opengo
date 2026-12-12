import { fromGtp, toGtp } from './coordinates.mjs';
import { BLACK, WHITE, colorCode, gameRules, emptyPosition, applySetup, groupAt, hasSetup, moveOf, nextMoveNumber, play, ruleOptions } from './rules.mjs';
import { copyBranch } from './sgf.mjs';
import { gameInfoNode } from './game.mjs';

// Review speed is separate from analysis of the current position. Snapshot
// the budget once so an edited setting cannot change a later setup segment.
export function reviewBudget(options, defaults) {
  const standard = options.visits || defaults.maxVisits || 125;
  const quick = Math.min(24, standard);
  return { standard, quick, visits: options.reviewSpeed === 'quick' ? quick : standard };
}

export function reviewTime(seconds) {
  const rounded = Math.max(1, Math.round(seconds));
  if (rounded < 60) return rounded + 's';
  const rest = rounded % 60;
  return Math.floor(rounded / 60) + 'm' + (rest ? ' ' + rest + 's' : '');
}

export function analysisConfig(game, defaults = {}, line = game.line()) {
  const props = gameInfoNode(line)?.props;
  const komi = Number(props?.KM?.[0] ?? defaults.komi ?? 0);
  const rules = gameRules(props?.RU?.[0] ?? defaults.rules);
  return { rules, komi: effectiveKomi(game.root, rules, komi) };
}

export function effectiveKomi(root, rules, komi) {
  if (!Number.isFinite(komi)) return 0;
  // Fox records store Chinese komi in hundredths of a stone and Japanese komi in hundredths of a point.
  if (Math.abs(komi) >= 50 && root.props.AP?.some(app => /(?:^|:)foxwq(?:$|:)/i.test(app))) {
    return komi / (rules === 'chinese' ? 50 : 100);
  }
  return komi;
}

export function kataGoKomi(komi) {
  return komi < 0 ? -Math.round(-komi * 2) / 2 : Math.round(komi * 2) / 2;
}

export function komiNotice(komi) {
  const rounded = kataGoKomi(komi);
  return rounded === komi ? '' : 'KataGo uses komi ' + rounded + ' (SGF: ' + komi + ').';
}

export function analysisSegments(game, line, defaults = {}, rules = analysisConfig(game, defaults, line)) {
  const { width, height } = game.size;
  const coord = point => toGtp(point, width, height);
  const config = { boardXSize: width, boardYSize: height, ...rules };
  const options = ruleOptions(config.rules);
  const territory = config.rules === 'japanese' || config.rules === 'korean';
  const segments = [];
  function start(position) {
    const initialStones = [];
    const checked = new Set();
    for (const [point, stone] of position.stones.entries()) {
      if (!stone) continue;
      if (!checked.has(point)) {
        const group = groupAt(position.stones, point, width, height);
        if (!group.liberties.size) throw new Error('KataGo cannot analyze a setup position with a group that has no liberties.');
        for (const member of group.stones) checked.add(member);
      }
      initialStones.push([colorCode(stone), coord(point)]);
    }
    // KataGo starts each setup segment with zero prisoners. Komi is awarded to White.
    const prisoners = territory ? position.captures[WHITE] - position.captures[BLACK] : 0;
    const segment = {
      config: rules,
      body: { ...config, komi: kataGoKomi(config.komi) + prisoners, initialStones, initialPlayer: colorCode(position.next), moves: [] },
      targets: new Map(),
    };
    segments.push(segment);
    return segment;
  }

  let segment;
  let position = emptyPosition(width, height, +game.root.props.HA?.[0] > 1 ? WHITE : BLACK);
  for (const node of line) {
    const move = moveOf(node, width, height);
    const setup = hasSetup(node.props);
    if (setup) position = applySetup(position, node.props);
    if (!segment || setup || (move && move.color !== position.next)) {
      const next = move && !node.props.PL ? move.color : position.next;
      position = applySetup(position, { PL: [colorCode(next)] });
      segment = start(position);
    }
    if (move) {
      const moveNumber = nextMoveNumber(node, position.moveNumber);
      const result = move.point === -1 ? { error: 'Point is outside the board' } :
        play(position, move.point, move.color, { ...options, moveNumber });
      if (result.error) throw new Error('KataGo cannot analyze this record. Move ' + moveNumber + ' is illegal: ' + result.error + '.');
      position = result.position;
      if (!segment.targets.has(segment.body.moves.length)) segment.targets.set(segment.body.moves.length, ['before-' + node.id]);
      segment.body.moves.push([colorCode(move.color), coord(move.point)]);
    }
    const turn = segment.body.moves.length;
    if (!segment.targets.has(turn)) segment.targets.set(turn, []);
    segment.targets.get(turn).push(node.id);
  }
  return segments;
}

export function bestMoves(result) {
  return [...(result?.moveInfos ?? [])].sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || b.visits - a.visits);
}

export function beforeMoveResult(game, node, results) {
  return results.get('before-' + node.id) ??
    (!hasSetup(node.props) ? results.get(game.parents.get(node.id)?.id) : undefined);
}

export function reviewSwings(line, results, width, height) {
  const swings = [];
  let previous;
  let number = 0;
  for (const node of line) {
    const move = moveOf(node, width, height);
    const after = results.get(node.id);
    if (move && move.point !== -1) {
      number = nextMoveNumber(node, number);
      const before = results.get('before-' + node.id) ?? (hasSetup(node.props) ? undefined : previous);
      const a = before?.rootInfo?.winrate;
      const b = after?.rootInfo?.winrate;
      if (Number.isFinite(a) && Number.isFinite(b)) {
        const sign = move.color === WHITE ? -1 : 1;
        const change = Number(((b - a) * sign * 100).toFixed(8));
        const scoreChange = (after.rootInfo.scoreLead - before.rootInfo.scoreLead) * sign;
        const best = bestMoves(before)[0]?.move;
        swings.push({ id: node.id, number, color: move.color, point: move.point,
          played: toGtp(move.point, width, height), best: best ?? null, bestPoint: fromGtp(best, width, height),
          change, loss: Math.max(0, -change), scoreChange: Number.isFinite(scoreChange) ? scoreChange : undefined });
      }
    }
    previous = after;
  }
  return swings;
}

export function biggestSwings(swings, count = 3) {
  return [...swings].sort((a, b) => Math.abs(b.change) - Math.abs(a.change) || a.number - b.number).slice(0, count);
}

export function reviewContext(selected, reviewed) {
  let index = 0;
  while (index < selected.length && index < reviewed.length && selected[index].id === reviewed[index].id) index++;
  return { line: reviewed, prefix: index, branch: index < selected.length && index < reviewed.length ? reviewed[index - 1]?.id : undefined };
}

function encodeEvaluation(result) {
  const info = result?.rootInfo;
  if (result?.isDuringSearch || ![info?.winrate, info?.scoreLead, info?.visits].every(Number.isFinite)) return;
  const best = bestMoves(result)[0]?.move;
  return [info.winrate.toFixed(6), info.scoreLead.toFixed(3), info.visits, best].filter(value => value !== undefined).join(':');
}

function decodeEvaluation(value) {
  const match = /^(0(?:\.\d+)?|1(?:\.0+)?):(-?\d+(?:\.\d+)?):(\d+)(?::(pass|[A-Z]+[1-9]\d*))?$/.exec(value ?? '');
  if (!match) return;
  const [, rate, score, count, move] = match;
  const rootInfo = { winrate: +rate, scoreLead: +score, visits: +count };
  if (!Number.isFinite(rootInfo.scoreLead) || !Number.isSafeInteger(rootInfo.visits)) return;
  return { rootInfo, moveInfos: move ? [{ move, order: 0 }] : [] };
}

export function readReview(game) {
  const results = new Map();
  const runs = new Map();
  const runPattern = /^([a-z0-9-]+)\|([a-z-]+)\|(-?[\d.e+]+)$/;
  for (const node of game.nodes.values()) {
    for (const value of node.props.GBT ?? []) {
      const match = runPattern.exec(value);
      if (!match || !Number.isFinite(Number(match[3]))) continue;
      const [, key, rules, komi] = match;
      runs.set(key, { key, tip: node.id, config: { rules, komi: +komi }, results: new Map() });
    }
  }
  function addEntries(id, values) {
    for (const value of values ?? []) {
      const [key, signature, encoded] = value.split('|');
      const run = runs.get(key);
      if (!run || !/^[0-9a-f]{16}$/.test(signature ?? '')) continue;
      const result = decodeEvaluation(encoded);
      if (result) run.results.set(id, { signature, result });
    }
  }
  let tip;
  for (const node of game.nodes.values()) {
    addEntries(node.id, node.props.GBW);
    addEntries('before-' + node.id, node.props.GBP);
    const evaluation = decodeEvaluation(node.props.GBW?.[0]);
    const baseline = decodeEvaluation(node.props.GBP?.[0]);
    if (evaluation) {
      results.set(node.id, evaluation);
      if (node.props.GBT?.[0] === '1') tip = node.id;
    }
    if (baseline) results.set('before-' + node.id, baseline);
  }
  return { results, tip, runs: [...runs.values()].filter(run => run.results.size) };
}

export function writeReviewRuns(root, runs) {
  const copy = copyBranch(root, false);
  const nodes = new Map();
  const stack = [copy];
  while (stack.length) {
    const node = stack.pop();
    nodes.set(node.id, node);
    for (const property of ['GBW', 'GBP', 'GBT']) delete node.props[property];
    for (const child of node.children) stack.push(child);
  }
  const append = (node, property, value) => (node.props[property] ??= []).push(value);
  for (const { key, ids, config, results } of runs) {
    const tip = nodes.get(ids.at(-1));
    if (!tip || !results.size) continue;
    append(tip, 'GBT', [key, config.rules, config.komi].join('|'));
    for (const [id, { signature, result }] of results) {
      const before = typeof id === 'string';
      const node = nodes.get(before ? Number(id.slice(7)) : id);
      const encoded = encodeEvaluation(result);
      if (node && encoded !== undefined) append(node, before ? 'GBP' : 'GBW', [key, signature, encoded].join('|'));
    }
  }
  return copy;
}

export function lossClass(loss) {
  if (loss >= 15) return 'blunder';
  if (loss >= 8) return 'mistake';
  if (loss >= 3) return 'inaccuracy';
  return '';
}

export function candidateLoss(move, best, player, metric = 'winrate') {
  const multiplier = (metric === 'winrate' ? 100 : 1) * (player === BLACK ? 1 : -1);
  const difference = (best[metric] - move[metric]) * multiplier;
  return Number.isFinite(difference) ? Math.max(0, Number(difference.toFixed(8))) : 0;
}

export function appendReviewComments(root, results) {
  const copy = copyBranch(root, false);
  const stack = [copy];
  while (stack.length) {
    const node = stack.pop();
    for (const child of node.children) stack.push(child);
    const result = results.get(node.id);
    const info = result?.rootInfo;
    if (result?.isDuringSearch || !Number.isFinite(info?.winrate)) continue;
    const fields = ['Black win ' + (100 * info.winrate).toFixed(1) + '%'];
    if (Number.isFinite(info.scoreLead)) {
      const side = info.scoreLead < 0 ? 'W+' : 'B+';
      fields.push('score ' + (info.scoreLead ? side + Math.abs(info.scoreLead).toFixed(1) : 'even'));
    }
    const best = bestMoves(result)[0]?.move;
    if (best) fields.push('best ' + best);
    if (Number.isFinite(info.visits)) fields.push(info.visits + ' visits');
    const notes = [...(node.props.C ?? [])];
    const original = (notes[0] ?? '').replace(/(?:^|\n\n)\[GoBan Studio KataGo\] Black win [^\n]*$/, '');
    notes[0] = [original, '[GoBan Studio KataGo] ' + fields.join(' · ')].filter(Boolean).join('\n\n');
    node.props.C = notes;
  }
  return copy;
}
