'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const { setTimeout: delay } = require('node:timers/promises');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { KataGo, toKataGoQuery } = require('../server/katago');
const { DEFAULTS, atomicWrite } = require('../server/config');
const { createServer } = require('../server/server');

test('local disk open preserves Shift_JIS bytes and saves decoded text as UTF-8', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'goban-file-test-'));
  const file = path.join(directory, 'game.sgf');
  t.mock.method(os, 'homedir', () => directory);
  const app = createServer();
  t.after(async () => {
    await app.close();
    await fs.unlink(file);
    await fs.rmdir(directory);
  });
  const original = Buffer.concat([Buffer.from('(;FF[4]SZ[9]CA[Shift_JIS]C['),
    Buffer.from([0x93, 0xfa, 0x96, 0x7b]), Buffer.from('])')]);
  await fs.writeFile(file, original);
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const url = 'http://127.0.0.1:' + app.server.address().port + '/api/file?path=game.sgf';
  const response = await fetch(url);
  assert.equal(response.status, 200);
  const { base64, etag, mtime, pathKey } = await response.json();
  assert.equal(typeof mtime, 'number');
  assert.ok(pathKey);
  const bytes = Buffer.from(base64, 'base64');
  assert.deepEqual(bytes, original);
  const { parseSgfBytes, serializeSgf } = await import('../web/js/sgf.mjs');
  const sgf = serializeSgf(parseSgfBytes(bytes), { utf8: true });
  const put = (contents, headers) => fetch(url, { method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ sgf: contents }) });
  const saved = await put(sgf, { 'If-Match': etag });
  assert.equal(saved.status, 200);
  assert.match(await fs.readFile(file, 'utf8'), /CA\[UTF-8\]C\[日本\]/);
  const version = await saved.json();
  assert.notEqual(version.etag, etag);
  const stale = await put('(;SZ[9]C[stale writer])', { 'If-Match': etag });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).etag, version.etag);
  assert.equal((await put('(;C[new file])', { 'If-None-Match': '*' })).status, 409);

  const changed = sgf.replace('日本', '韓国');
  await fs.writeFile(file, changed);
  await fs.utimes(file, new Date(version.mtime), new Date(version.mtime));
  const external = await put(sgf, { 'If-Match': version.etag });
  assert.equal(external.status, 409);
  assert.equal(await fs.readFile(file, 'utf8'), changed);
  const externalTag = (await external.json()).etag;
  const writes = await Promise.all(['(;C[writer one])', '(;C[writer two])'].map(contents =>
    put(contents, { 'If-Match': externalTag })));
  assert.deepEqual(writes.map(response => response.status).sort(), [200, 409]);
  await fs.unlink(file);
  assert.equal((await put(sgf, { 'If-Match': externalTag })).status, 409);
  assert.equal((await put(sgf, { 'If-None-Match': '*' })).status, 200);
});

const position = {
  id: 'game', boardXSize: 25, boardYSize: 9, rules: 'aga', komi: 7.5,
  initialStones: [['B', 'z9']], initialPlayer: 'W', moves: [['W', 'PASS'], ['B', 'A2']],
  includeOwnership: true, includePVVisits: true, reportDuringSearchEvery: 0.3, priority: 10,
};

test('converts rectangular positions and pins analysis to Black’s perspective', () => {
  assert.deepEqual(toKataGoQuery(position, { ...DEFAULTS, maxVisits: 300, maxTime: 8 }), {
    ...position, initialStones: [['B', 'Z9']], moves: [['W', 'pass'], ['B', 'A2']],
    analyzeTurns: [2], maxVisits: 300, overrideSettings: { reportAnalysisWinratesAs: 'BLACK', maxTime: 8 },
  });
  assert.deepEqual(toKataGoQuery({ ...position, analyzeTurns: [0, 2], maxVisits: 25 }).analyzeTurns, [0, 2]);
  assert.equal(toKataGoQuery({ ...position, komi: 6.25 }).komi, 6.5);
  assert.equal(toKataGoQuery({ ...position, komi: -6.25 }).komi, -6.5);
});

test('rejects invalid turns, coordinates and malformed settings in queries', () => {
  for (const [change, problem] of [
    [{ moves: [['B', 'I1']] }, /coordinate/],
    [{ moves: [['B', 'A10']] }, /coordinate/],
    [{ initialStones: [['B', 'pass']] }, /coordinate/],
    [{ analyzeTurns: [0, 0] }, /unique/],
    [{ analyzeTurns: [3] }, /analyzeTurns/],
    [{ maxVisits: '300' }, /maxVisits/],
    [{ includeOwnership: 'yes' }, /boolean/],
  ]) {
    assert.throws(() => toKataGoQuery({ ...position, ...change }), problem);
  }
});

class MockChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new PassThrough();
    this.stderr = new PassThrough();
    this.stdin = new PassThrough();
    this.commands = [];
    this.stdin.on('data', chunk => this.commands.push(JSON.parse(chunk.toString())));
    this.stdin.on('finish', () => this.exit(0));
  }

  emitLine(message) {
    this.stdout.write(JSON.stringify(message) + '\n');
  }

  exit(code) {
    this.stdout.end();
    this.stderr.end();
    this.emit('close', code);
  }

  kill() { this.exit(1); }
}

function mockEngine() {
  const children = [];
  const engine = new KataGo(() => {
    const child = new MockChild();
    children.push(child);
    return child;
  });
  engine.start({ executable: 'fake-katago', model: 'fake-network', config: 'fake-config', numThreads: 4, backend: 'opencl' });
  const child = children[0];
  assert.deepEqual(child.commands[0], { id: 'version', action: 'query_version' });
  child.stdout.write('log line\n{"id":"ver');
  child.stdout.write('sion","version":"1.18.1"}\n');
  assert.equal(engine.state, 'ready');
  return { engine, child, children };
}

const result = (id, turnNumber, isDuringSearch) => ({
  id, turnNumber, isDuringSearch,
  rootInfo: { currentPlayer: 'W', winrate: 0.25, scoreLead: -9, visits: 30 },
  moveInfos: [{ move: 'A2', visits: 30, winrate: 0.25, scoreLead: -9, prior: 0.5, order: 0, pv: ['A2'], lcb: 0.3 }],
  ownership: [0.2, -0.4],
});

test('streams partial and final results for each turn under the client id', async t => {
  const { engine, child } = mockEngine();
  t.after(() => engine.stop());
  const output = [];
  engine.on('analysis', event => output.push(event));
  engine.submit(toKataGoQuery({ ...position, analyzeTurns: [0, 2] }));
  const id = child.commands[1].id;
  child.emitLine(result(id, 0, true));
  child.emitLine(result(id, 0, false));
  child.emitLine(result(id, 2, false));
  child.emitLine(result(id, 2, false));
  assert.deepEqual(output, [result('game', 0, true), result('game', 0, false), result('game', 2, false)]);
  assert.equal(engine.queries.size, 0);
});

test('superseding a client id and terminating all suppress stale results', async t => {
  const { engine, child } = mockEngine();
  t.after(() => engine.stop());
  const output = [];
  engine.on('analysis', event => output.push(event));
  engine.submit(toKataGoQuery(position));
  engine.submit(toKataGoQuery(position));
  const oldId = child.commands[1].id;
  const newId = child.commands[3].id;
  assert.notEqual(oldId, newId);
  assert.deepEqual(child.commands[2], { id: 'cancel', action: 'terminate', terminateId: oldId });
  child.emitLine(result(oldId, 2, false));
  child.emitLine(result(newId, 2, true));
  engine.terminate();
  assert.equal(child.commands[4].action, 'terminate_all');
  child.emitLine(result(newId, 2, false));
  assert.deepEqual(output.map(event => [event.id, event.isDuringSearch]), [['game', true]]);
  assert.equal(engine.clients.size, 0);
});

test('reports query errors, captures crashes and restarts automatically', async t => {
  const { engine, child, children } = mockEngine();
  t.after(() => engine.stop());
  engine.submit(toKataGoQuery(position));
  const queryError = once(engine, 'queryError');
  child.emitLine({ id: child.commands[1].id, field: 'moves', error: 'Illegal move' });
  assert.deepEqual(await queryError, [{ id: 'game', message: 'moves: Illegal move' }]);
  engine.submit(toKataGoQuery({ ...position, id: 'another' }));
  const interrupted = once(engine, 'queryError');
  const crashed = once(engine, 'status');
  child.stderr.write('GPU device disconnected\n');
  child.exit(1);
  assert.equal((await interrupted)[0].id, 'another');
  assert.match((await crashed)[0].message, /GPU device disconnected/);
  engine.restartTimer.ref();
  const restarted = once(engine, 'status');
  const [status] = await Promise.race([restarted, delay(3000, null, { ref: false })]);
  assert.equal(status.engine, 'starting');
  children[1].emitLine({ id: 'version', version: '1.18.1' });
  assert.equal(engine.state, 'ready');
});

test('a malformed final turn is reported as an error and the remaining query is terminated', async t => {
  const { engine, child } = mockEngine();
  t.after(() => engine.stop());
  engine.submit(toKataGoQuery({ ...position, analyzeTurns: [0, 2] }));
  const id = child.commands[1].id;
  const error = once(engine, 'queryError');
  child.emitLine({ ...result(id, 0, false), moveInfos: [null] });
  assert.deepEqual(await error, [{ id: 'game', turnNumber: 0,
    message: 'KataGo returned a malformed final result for turn 0.' }]);
  assert.deepEqual(child.commands.at(-1), { id: 'cancel', action: 'terminate', terminateId: id });
  assert.equal(engine.queries.size, 0);
});

test('an external edit during the ETag check and a late create both return conflict', async t => {
  const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'goban-conflict-test-')));
  const file = path.join(directory, 'race.sgf');
  const create = path.join(directory, 'new.sgf');
  t.mock.method(os, 'homedir', () => directory);
  const app = createServer();
  t.after(async () => {
    await app.close();
    await fs.unlink(file);
    await fs.unlink(create);
    await fs.rmdir(directory);
  });
  await fs.writeFile(file, '(;C[original])');
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = 'http://127.0.0.1:' + app.server.address().port + '/api/file?path=';
  const { etag } = await (await fetch(base + 'race.sgf')).json();
  function put(name, headers) {
    return fetch(base + name, { method: 'PUT', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ sgf: '(;C[editor draft])' }) });
  }
  const lstat = fs.lstat.bind(fs);
  const external = '(;C[externally updated while checking the ETag])';
  t.mock.method(fs, 'lstat', async (path, options) => {
    if (path === file && options?.bigint) await fs.writeFile(file, external);
    return lstat(path, options);
  });
  const stale = await put('race.sgf', { 'If-Match': etag });
  assert.equal(stale.status, 409);
  assert.notEqual((await stale.json()).etag, etag);
  assert.equal(await fs.readFile(file, 'utf8'), external);
  const link = fs.link.bind(fs);
  t.mock.method(fs, 'link', async (temp, destination) => {
    if (destination === create) await fs.writeFile(create, external);
    return link(temp, destination);
  });
  assert.equal((await put('new.sgf', { 'If-None-Match': '*' })).status, 409);
  assert.equal(await fs.readFile(create, 'utf8'), external);
});

test('file aliases share a path key and serialize on a case-insensitive filesystem', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'goban-case-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await fs.writeFile(path.join(directory, 'Game.sgf'), '(;C[original])');
  try {
    await fs.stat(path.join(directory, 'game.sgf'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return t.skip('The fixture filesystem is case-sensitive.');
  }
  t.mock.method(os, 'homedir', () => directory);
  const app = createServer();
  t.after(() => app.close());
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const url = name => `http://127.0.0.1:${app.server.address().port}/api/file?path=${name}`;
  const [original, alias] = await Promise.all(['Game.sgf', 'game.sgf'].map(async name => (await fetch(url(name))).json()));
  assert.equal(alias.pathKey, original.pathKey);
  const put = (name, headers) => fetch(url(name), { method: 'PUT',
    headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ sgf: `(;C[${name}])` }) });
  const writes = await Promise.all(['Game.sgf', 'game.sgf'].map(name => put(name, { 'If-Match': original.etag })));
  assert.deepEqual(writes.map(response => response.status).sort(), [200, 409]);
  for (const response of writes) assert.equal((await response.json()).pathKey, original.pathKey);
  const creates = await Promise.all(['New.sgf', 'new.sgf'].map(name => put(name, { 'If-None-Match': '*' })));
  assert.deepEqual(creates.map(response => response.status).sort(), [200, 409]);
  const [first, second] = await Promise.all(creates.map(response => response.json()));
  assert.equal(first.pathKey, second.pathKey);
});

test('atomic replacement preserves file permissions', { skip: process.platform === 'win32' }, async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'goban-mode-test-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'private.sgf');
  await fs.writeFile(file, '(;C[original])', { mode: 0o600 });
  await atomicWrite(file, '(;C[saved])');
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.equal(await fs.readFile(file, 'utf8'), '(;C[saved])');
});

test('startup recognizes Metal even if an older installation recorded CPU', async t => {
  const child = new MockChild();
  const engine = new KataGo(() => child);
  t.after(() => engine.stop());
  engine.start({ executable: 'fake-katago', model: 'fake-network', config: 'fake-config', numThreads: 4, backend: 'cpu' });
  const ready = once(engine, 'status');
  child.stderr.write('Metal backend 0: GPU mode - using MPSGraph (GPU)\n');
  child.emitLine({ id: 'version', version: '1.18.2' });
  assert.equal((await ready)[0].backend, 'metal');
});
