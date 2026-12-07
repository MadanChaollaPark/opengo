import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commitSession, indexKey, restoreSession, stageSession } from '../web/js/session.mjs';
import { Game, treeLayout } from '../web/js/game.mjs';
import { parseSgf, serializeSgf } from '../web/js/sgf.mjs';

class Storage {
  values = new Map();
  get length() { return this.values.size; }
  key(index) { return [...this.values.keys()][index]; }
  getItem(key) { return this.values.get(key) ?? null; }
  setItem(key, value) { this.values.set(key, value); }
  removeItem(key) { this.values.delete(key); }
}

const write = (id, version, expected, contentChanged = true) =>
  ({ id, version, expected, contentChanged, game: { root: { props: { C: [version] } } } });
const change = (owner, games, closed = [], extra) =>
  ({ owner, updatedAt: 123, games, closed, ...extra });

test('restore merges per-game records and pagehide changes from independent tabs', () => {
  const storage = new Storage();
  commitSession(storage, change('A', [write('A', 'A1')], [], { settings: { theme: 'dark' } }));
  stageSession(storage, change('B', [write('B', 'B1')], [], { active: 'B', settings: { treeCollapsed: true } }));
  commitSession(storage, change('C', [write('C', 'C1')], [{ id: 'A', expected: 'A1' }]));
  const restored = restoreSession(storage);
  assert.deepEqual(restored.records.map(record => [record.id, record.owner, record.updatedAt]), [['C', 'C', 123], ['B', 'B', 123]]);
  assert.deepEqual(restored.settings, { theme: 'dark', treeCollapsed: true });
  assert.equal(restored.active, 'B');
  assert.deepEqual(restoreSession(storage), restored);
});

test('stale navigation and close preserve newer edits, and divergent edits keep both games', () => {
  const storage = new Storage();
  commitSession(storage, change('A', [write('game', 'original')]));
  commitSession(storage, change('B', [write('game', 'latest', 'original')]));
  commitSession(storage, change('C', [write('game', 'stale-cursor', 'original', false)], [{ id: 'game', expected: 'original' }]));
  const fork = change('C', [write('game', 'fork', 'original')]);
  commitSession(storage, fork);
  commitSession(storage, fork);
  assert.deepEqual(restoreSession(storage).records.map(record => [record.id, record.version]), [['game', 'latest'], ['fork', 'fork']]);
});

test('legacy session migrates once and valid records outside the index still restore', () => {
  const storage = new Storage();
  const game = { root: { props: {} }, current: 1, choices: [] };
  storage.setItem('goban-studio-session-v1', JSON.stringify({ version: 2, active: 0, tabs: [game] }));
  assert.equal(restoreSession(storage).active, 'legacy-0');
  storage.setItem(indexKey, JSON.stringify({ ids: ['missing'] }));
  assert.deepEqual(restoreSession(storage).records.map(record => record.game), [game]);
  assert.equal(storage.getItem('goban-studio-session-v1'), null);
});

test('cursor-only updates neither fork a later edit nor block closing an unchanged game', () => {
  const storage = new Storage();
  commitSession(storage, change('A', [write('game', 'original')]));
  commitSession(storage, change('B', [write('game', 'cursor', 'original', false)]));
  assert.equal(restoreSession(storage).records[0].contentVersion, 'original');
  commitSession(storage, change('A', [write('game', 'edited', 'original')]));
  assert.deepEqual(restoreSession(storage).records.map(record => [record.id, record.version]), [['game', 'edited']]);
  commitSession(storage, change('B', [write('game', 'later-cursor', 'edited', false)]));
  commitSession(storage, change('A', [], [{ id: 'game', expected: 'edited' }]));
  assert.deepEqual(restoreSession(storage).records, []);
});

test('quota failure during replay restores saved games and applies all pending changes in memory', () => {
  const storage = new Storage();
  commitSession(storage, change('A', [write('first', 'A1'), write('second', 'A2')]));
  stageSession(storage, change('B', [write('first', 'B1', 'A1')], [], { active: 'first' }));
  stageSession(storage, change('C', [write('third', 'C1')], [], { updatedAt: 124, settings: { graphHeight: 200 } }));
  const storedSet = storage.setItem.bind(storage);
  storage.setItem = () => { throw new DOMException('Full', 'QuotaExceededError'); };
  const restored = restoreSession(storage);
  assert.equal(restored.warning.name, 'QuotaExceededError');
  assert.deepEqual(restored.records.map(({ id, version }) => [id, version]), [['first', 'B1'], ['second', 'A2'], ['third', 'C1']]);
  assert.equal(restored.active, 'first');
  assert.deepEqual(restored.settings, { graphHeight: 200 });
  assert.ok(storage.getItem(indexKey + ':pending:B'));
  assert.ok(storage.getItem(indexKey + ':pending:C'));
  storage.setItem = storedSet;
  const recovered = restoreSession(storage);
  assert.deepEqual(recovered.records, restored.records);
  assert.equal(recovered.warning, undefined);
  assert.equal(storage.getItem(indexKey + ':pending:B'), null);
  assert.equal(storage.getItem(indexKey + ':pending:C'), null);
});

test('a full store still restores a legacy session before migration can write', () => {
  const storage = new Storage();
  const game = new Game(parseSgf('(;SZ[9]GN[Legacy];B[dd])')[0]);
  storage.setItem('goban-studio-session-v1', JSON.stringify({ version: 2, active: 0, tabs: [game.snapshot()] }));
  storage.setItem = () => { throw new DOMException('Full', 'QuotaExceededError'); };
  const restored = restoreSession(storage);
  assert.equal(restored.active, 'legacy-0');
  assert.equal(restored.warning.name, 'QuotaExceededError');
  assert.equal(serializeSgf([restored.records[0].game.root]), serializeSgf([game.root]));
  assert.ok(storage.getItem('goban-studio-session-v1'));
});

test('autosave and pagehide journal round-trip a 10,000-node chain and a wide variation tree', () => {
  const storage = new Storage();
  const chain = new Game(parseSgf('(;SZ[9]' + ';B[];W[]'.repeat(4999) + ';B[]N[Last]C[a\\]b])')[0]);
  chain.jump(chain.line().at(-1).id);
  const wide = new Game(parseSgf('(;SZ[9]' + Array.from({ length: 2000 }, (_, i) => '(;N[' + i + '])').join('') + ')')[0]);
  wide.jump(wide.root.children.at(-1).id);
  commitSession(storage, change('A', [{ ...write('chain', 'A1'), game: chain.snapshot() }]));
  stageSession(storage, change('B', [{ ...write('wide', 'B1'), game: wide.snapshot() }]));
  const restored = restoreSession(storage);
  assert.equal(restored.warning, undefined);
  for (const [i, original] of [chain, wide].entries()) {
    const { root, current, choices } = restored.records[i].game;
    const game = new Game(root, current, choices);
    assert.equal(game.current, original.current);
    assert.deepEqual(game.choices, original.choices);
    assert.equal(serializeSgf([game.root]), serializeSgf([original.root]));
  }
  const deepLayout = treeLayout(restored.records[0].game.root);
  assert.deepEqual([deepLayout.items.length, deepLayout.rows, deepLayout.columns], [10000, 1, 10000]);
  const wideLayout = treeLayout(restored.records[1].game.root);
  assert.deepEqual([wideLayout.items.length, wideLayout.rows, wideLayout.columns], [2001, 2000, 2]);
  assert.equal(wideLayout.items.at(-1).node.props.N[0], '1999');
});
