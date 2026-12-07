import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Game, treeLayout } from '../web/js/game.mjs';
import { annotationChanges, clockDisplay, labelsAt, variationMarkers } from '../web/js/editing.mjs';
import { BLACK, WHITE } from '../web/js/rules.mjs';
import { parseSgf } from '../web/js/sgf.mjs';

test('annotation edits write one mark per group and only annotate moves, including passes', () => {
  const [root] = parseSgf('(;SZ[9]BM[1]GB[1];B[]TE[2]GW[1])');
  const game = new Game(root);
  game.setProperties(root.id, annotationChanges(root, 'IT:1', 'HO:2'));
  assert.deepEqual(root.props.HO, ['2']);
  assert.equal(root.props.GB, undefined);
  assert.equal(root.props.BM, undefined);
  const pass = root.children[0];
  game.setProperties(pass.id, annotationChanges(pass, 'DO:1', 'GB:2'));
  assert.deepEqual(pass.props.DO, ['']);
  assert.deepEqual(pass.props.GB, ['2']);
  assert.equal(pass.props.TE, undefined);
  assert.equal(pass.props.GW, undefined);
});

test('move jumps and tree numbers follow MN overrides and continue across passes and comments', () => {
  const [root] = parseSgf('(;SZ[9];B[aa]MN[42];C[comment];W[];B[bb]MN[-1];W[cc])');
  const game = new Game(root);
  assert.deepEqual(treeLayout(root).items.map(item => item.count), [0, 42, 42, 43, -1, 0]);
  assert.equal(game.jumpMove(43), true);
  assert.equal(game.position().pass, true);
  assert.equal(game.jumpMove(2), false);
  assert.equal(game.position().moveNumber, 43);
  assert.equal(game.jumpMove(-1), true);
  assert.deepEqual(game.node.props.B, ['bb']);
  assert.equal(game.jumpMove(0), true);
  assert.deepEqual(game.node.props.W, ['cc']);
});

test('the active branch controls player clocks and regular time clears the overtime display', () => {
  const [root] = parseSgf('(;SZ[9]TM[1800];B[aa]BL[9.5]OB[4];W[bb]WL[67.25]OW[1](;B[cc]BL[0])(;B[dd]OB[3]))');
  const game = new Game(root);
  const line = game.line();
  assert.equal(clockDisplay(game.timing(BLACK)), '30:00');
  game.jump(line[2].id);
  assert.equal(clockDisplay(game.timing(BLACK)), '0:09.5 · 4 OT');
  assert.equal(clockDisplay(game.timing(WHITE)), '1:07.25 · 1 OT');
  game.jump(line[3].id);
  assert.equal(clockDisplay(game.timing(BLACK)), '0:00');
  game.vary(1);
  assert.equal(clockDisplay(game.timing(BLACK)), '3 OT');
  assert.equal(clockDisplay({ seconds: '59.9999' }), '1:00');
});

test('shift-click targets a stone on the selected line and variation shortcuts work from within a branch', () => {
  const [root] = parseSgf('(;SZ[9];B[aa](;W[bb];B[cc])(;W[dd];B[ee]))');
  const game = new Game(root);
  const [, fork, main, leaf] = game.line();
  const side = fork.children[1];
  game.jump(fork.id);
  assert.deepEqual(variationMarkers(game, 0).map(({ id, label }) => [id, label]), [[main.id, 'A'], [side.id, 'B']]);
  assert.deepEqual(variationMarkers(game, 3), []);
  assert.equal(game.moveAt(10), main);
  assert.equal(game.moveAt(30), undefined);
  game.jump(leaf.id);
  assert.equal(game.moveAt(0), fork);
  game.vary(1);
  assert.equal(game.node, side);
  assert.deepEqual(variationMarkers(game, 1).map(marker => marker.id), [main.id]);
});

test('labels toggle and fill the next unused letter or number while custom labels replace the point', () => {
  const letters = ['aa:A', 'bb:C', 'cc:1'];
  assert.deepEqual(labelsAt(letters, 'dd', 'letters'), [...letters, 'dd:B']);
  assert.deepEqual(labelsAt(letters, 'dd', 'numbers'), [...letters, 'dd:2']);
  assert.deepEqual(labelsAt(letters, 'aa', 'letters'), ['bb:C', 'cc:1']);
  assert.deepEqual(labelsAt(letters, 'cc', 'letters', ':]'), ['aa:A', 'bb:C', 'cc::]']);
  assert.deepEqual(labelsAt(letters, 'aa', 'letters', ''), ['bb:C', 'cc:1']);
});
test('pasting validates every variation before editing the tree', () => {
  const game = new Game(parseSgf('(;SZ[9]AB[dd])')[0]);
  const [branch] = parseSgf('(;W[gg](;B[aa])(;B[dd]))');
  assert.match(game.pasteBranch(branch), /Move 2: Intersection is occupied/);
  assert.equal(game.root.children.length, 0);
  assert.equal(game.position().stones[30], 1);
  assert.equal(game.undoStack.length, 0);
  assert.match(game.pasteBranch(parseSgf('(;AW[dd])')[0]), /would replace an existing stone/);
  assert.equal(game.pasteBranch(parseSgf('(;W[gg];B[aa])')[0]), undefined);
  assert.equal(game.position().moveCount, 1);
  assert.equal(game.line().length, 3);
});

test('removing one node preserves legal children and rejects an illegal continuation', () => {
  const game = new Game(parseSgf('(;SZ[9];C[remove](;B[aa])(;B[bb]))')[0]);
  const [root, comment] = game.line();
  const variation = comment.children[1];
  game.jump(variation.id);
  game.jump(comment.id);
  assert.equal(game.removeNode(), undefined);
  assert.equal(game.current, variation.id);
  assert.deepEqual(root.children.map(node => node.props.B[0]), ['aa', 'bb']);
  assert.equal(game.undo(), true);
  assert.equal(game.node.props.C[0], 'remove');

  const legal = new Game(parseSgf('(;SZ[9];B[aa];W[bb])')[0]);
  legal.navigate(1);
  assert.equal(legal.removeNode(), undefined);
  assert.equal(legal.position().moveCount, 1);
  assert.deepEqual(legal.node.props.W, ['bb']);

  const illegal = new Game(parseSgf('(;SZ[9]AB[aa];AE[aa];W[aa])')[0]);
  illegal.navigate(1);
  assert.match(illegal.removeNode(), /Intersection is occupied/);
  assert.deepEqual(illegal.node.props.AE, ['aa']);
  assert.equal(illegal.undoStack.length, 0);
});
