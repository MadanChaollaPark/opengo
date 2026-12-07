import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseSgf, parseSgfBytes, serializeSgf } from '../web/js/sgf.mjs';
import { boardSize, expandPoints, fixedHandicap, fromGtp, readMove, toGtp } from '../web/js/coordinates.mjs';
import { Game, newGame, positionSignature, treeLayout } from '../web/js/game.mjs';

function content(node) {
  return { props: { ...node.props }, children: node.children.map(content) };
}

test('unedited SGF preserves CRLF and escaped line continuations in raw comment and vendor values', () => {
  const source = '(;C[First\r\nsecond\\\r\n joined]XX[a\\]\r\nb])';
  const [root] = parseSgf(source);
  assert.equal(root.props.C[0], 'First\nsecond joined');
  assert.equal(root.props.XX[0], 'a]\nb');
  assert.equal(serializeSgf([root]), source + '\n');
});

test('undeclared Korean legacy files can use an explicit fallback and invalid declared UTF-8 is reported', () => {
  const bytes = (...parts) => Uint8Array.from(parts.flatMap(part =>
    typeof part === 'string' ? Array.from(new TextEncoder().encode(part)) : [part]));
  const legacy = bytes('(;PB[', 0xb9, 0xd9, 0xb5, 0xcf, '])');
  assert.equal(parseSgfBytes(legacy, { fallbackEncoding: 'euc-kr' })[0].props.PB[0], '바둑');
  assert.throws(() => parseSgfBytes(bytes('(;CA[UTF-8]PB[', 0xff, '])')), /invalid UTF-8/);
});

test('SGF FF4 round-trips collections, variations, unknown values and composed escaping', () => {
  const source = String.raw`(;FF[4]GM[1]CA[UTF-8]SZ[13:9]AP[Name\:with colon:1.2]AB[aa:bc][ii]
C[Some \] brackets, \\ and embedded (;text).]XX[][work\:note]
;W[]N[Pass]LB[ac:A\:B]AR[aa:bc]DD[ea:fc]
(;B[ai]C[Joseon 바둑])
(;B[bi];W[ci]))
(;FF[4]GM[1]SZ[9]HA[2]AB[gc][cg]PL[W]C[第二局];W[ee])`;
  const games = parseSgf(source);
  const [first, second] = games;
  assert.deepEqual(boardSize(first), { width: 13, height: 9 });
  assert.equal(first.props.C[0], 'Some ] brackets, \\ and embedded (;text).');
  assert.deepEqual(first.props.XX, ['', 'work:note']);
  assert.deepEqual(expandPoints(first.props.AB, 13, 9), [0, 1, 13, 14, 26, 27, 112]);
  assert.equal(first.children[0].children.length, 2);
  assert.equal(first.children[0].props.LB[0], 'ac:A:B');
  assert.equal(second.props.PL[0], 'W');
  const saved = serializeSgf(games);
  assert.ok(saved.includes(String.raw`AP[Name\:with colon:1.2]`));
  assert.ok(saved.includes(String.raw`LB[ac:A\:B]`));
  assert.deepEqual(parseSgf(saved).map(content), games.map(content));
});

test('Text preserves line breaks, SimpleText folds whitespace, and backslash-newline joins both', () => {
  const source = '(;C[a\r\nb\\\r\nc\td]N[a\rb\\\nc\td]ZZ[A\nB])';
  const [node] = parseSgf(source);
  assert.equal(node.props.C[0], 'a\nbc d');
  assert.equal(node.props.N[0], 'a bc d');
  assert.equal(node.props.ZZ[0], 'A\nB');
  assert.deepEqual(parseSgf(serializeSgf([node])).map(content), [content(node)]);
});

test('SGF parser reports malformed trees and handles long sequences iteratively', () => {
  for (const source of ['', '(;C[never ends)', '(;B[aa]', '(;C[ok](;B[aa]);B[bb])', '()']) {
    assert.throws(() => parseSgf(source), SyntaxError);
  }
  const [node] = parseSgf('(;FF[4]' + ';B[]'.repeat(12000) + ')');
  assert.equal(serializeSgf([node]).match(/;B\[\]/g).length, 12000);
});

test('byte import honors UTF-8, ISO-8859-1, GB2312, EUC-KR and Shift_JIS within one collection', () => {
  const prefix = value => Buffer.from(value);
  const source = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]), prefix('(;CA[UTF-8]C[바둑])\n'),
    prefix('(;C[caf'), Buffer.from([0xe9]), prefix('])'),
    prefix('(;CA[GB2312]C['), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]), prefix('])'),
    prefix('(;CA[EUC-KR]C['), Buffer.from([0xc7, 0xd1, 0xb1, 0xdb]), prefix('])'),
    // 表 ends in the byte 0x5c, which would otherwise consume the closing bracket.
    prefix('(;C['), Buffer.from([0x95, 0x5c]), prefix(']CA[Shift_JIS])'),
  ]);
  const games = parseSgfBytes(source);
  assert.deepEqual(games.map(node => node.props.C[0]), ['바둑', 'café', '中文', '한글', '表']);
  const saved = parseSgfBytes(new TextEncoder().encode(serializeSgf(games, { utf8: true })));
  assert.ok(saved.every(node => node.props.CA[0] === 'UTF-8'));
  assert.deepEqual(saved.map(node => node.props.C), games.map(node => node.props.C));
});

test('rectangular GTP coordinates, legacy pass, and handicap placement', () => {
  assert.equal(toGtp(8, 13, 9), 'J9');
  assert.equal(fromGtp('A1', 13, 9), 104);
  assert.equal(fromGtp('I5', 13, 9), -1);
  assert.equal(toGtp(25, 26, 3), 'AA3');
  assert.equal(fromGtp('AA3', 26, 3), 25);
  assert.equal(readMove('tt', 19, 19), null);
  assert.equal(readMove('tt', 25, 25), 494);
  assert.deepEqual(fixedHandicap(19, 19, 2).map(point => toGtp(point, 19, 19)), ['Q16', 'D4']);
  assert.equal(fixedHandicap(9, 9, 9).length, 9);
  assert.deepEqual(fixedHandicap(7, 11, 7), []);
});

test('game edits support branches, reordering, promotion, copy, undo, redo and selected-path navigation', () => {
  const game = new Game(newGame(9));
  const root = game.current;
  game.entry(game.position(), 0);
  const one = game.current;
  game.entry(game.position(), 1);
  const firstVariation = game.current;
  game.jump(one);
  game.entry(game.position(), 2);
  const alternate = game.current;
  assert.deepEqual(game.root.children[0].children.map(node => node.id), [firstVariation, alternate]);
  assert.deepEqual(game.line().map(node => node.id), [root, one, alternate]);
  assert.equal(treeLayout(game.root).rows, 2);
  assert.equal(game.moveBranch(-1), true);
  assert.equal(game.root.children[0].children[0].id, alternate);
  assert.equal(game.undo(), true);
  assert.equal(game.root.children[0].children[0].id, firstVariation);
  assert.equal(game.redo(), true);
  assert.equal(game.root.children[0].children[0].id, alternate);
  game.vary(1);
  assert.equal(game.current, firstVariation);
  assert.equal(game.promote(), true);
  assert.equal(game.root.children[0].children[0].id, firstVariation);
  const copied = game.node;
  game.jump(alternate);
  game.addBranch(copied);
  assert.notEqual(game.current, firstVariation);
  assert.deepEqual(game.node.props, copied.props);
  game.removeBranch();
  assert.equal(game.current, alternate);
  game.navigate(-10);
  assert.equal(game.current, root);
  game.jumpMove(2);
  assert.equal(game.current, alternate);
});

test('mid-game setup and PL replay without losing move or capture history', () => {
  const [root] = parseSgf('(;SZ[9:7]HA[2]AB[cc][eg];W[dd];AE[cc]AW[aa:ab]PL[W];W[fg]MN[30])');
  const game = new Game(root);
  assert.equal(game.position().next, 2);
  game.navigate(4);
  assert.equal(game.position().next, 1);
  assert.equal(game.position().moveCount, 2);
  assert.equal(game.position().moveNumber, 30);
  assert.equal(game.position().stones[20], 0);
  assert.equal(game.position().stones[9], 2);
  game.setup('AE', 9);
  assert.equal(game.node.props.AE[0], 'ab');
  assert.equal(game.position().stones[9], 0);
  const signature = positionSignature(game, game.node);
  game.setProperties(game.current, { C: ['Record an observation'] });
  assert.equal(positionSignature(game, game.node), signature);
  game.setPlayer('W');
  assert.equal(game.position().next, 2);
  assert.notEqual(positionSignature(game, game.node), signature);
});

test('setup editing expands compressed lists only when touched and supports erase overrides', () => {
  const [root] = parseSgf('(;SZ[9]AB[aa:bc]AW[cc])');
  const game = new Game(root);
  game.setup('AB', 0);
  assert.deepEqual(game.root.props.AB, ['aa:bc']);
  game.setup('AW', 0);
  assert.equal(game.position().stones[0], 2);
  assert.equal(game.root.props.AB.length, 5);
  game.setup('AE', 0);
  assert.equal(game.position().stones[0], 0);
  assert.deepEqual(game.root.props.AE, ['aa']);
  game.undo();
  assert.equal(game.position().stones[0], 2);
});

test('dim markup is inherited until a node explicitly clears it', () => {
  const [root] = parseSgf('(;SZ[9]DD[aa:bb];B[aa];W[bc]DD[];B[cc])');
  const game = new Game(root);
  game.navigate(1);
  assert.deepEqual(game.inheritedProperty('DD'), ['aa:bb']);
  game.navigate(2);
  assert.deepEqual(game.inheritedProperty('DD'), ['']);
});

test('result validation accepts SGF scores and reports imported invalid results without changing them', async () => {
  const { resultWarning, gameResultWarning } = await import('../web/js/sgf.mjs');
  for (const result of ['B+R', 'W+T', 'B+F', 'W+0.5', 'B+12', '0', 'Draw', 'Void', '?', '']) {
    assert.equal(resultWarning(result), '');
  }
  const roots = parseSgf('(;RE[Draw])(;SZ[9];RE[White+0.5])');
  assert.match(gameResultWarning(roots), /Use W\+0\.5/);
  assert.match(serializeSgf(roots), /RE\[White\+0\.5\]/);
  assert.ok(resultWarning('B+-0.5'));
});
