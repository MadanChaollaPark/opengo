'use strict';

const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { EventTarget, Event, MessageEvent } = globalThis;
const { OgsSession } = require('../server/ogs');
const { fromGameData, outcome, clockData } = require('../server/ogs-game');
const { PlayOkSession } = require('../server/playok');
const { decodeMoves, readPlayokState } = require('../server/playok-game');

const board = {
  game_id: 555, width: 9, height: 9, komi: 7.5, rules: 'japanese', initial_player: 'black',
  players: { black: { id: 18, username: 'Sora', ranking: 28 }, white: { id: 21, username: 'Sol', ranking: 17 } },
  phase: 'play', moves: [],
};

class OgsSocket extends EventTarget {
  constructor(answer) {
    super();
    this.answer = answer;
    this.frames = [];
    queueMicrotask(() => {
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }

  push(frame) {
    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(frame) }));
  }

  send(raw) {
    const frame = JSON.parse(raw);
    this.frames.push(frame);
    const [command, data, id] = frame;
    queueMicrotask(() => {
      if (id !== undefined) this.push([id, this.answer(command, data), null]);
    });
  }

  close() { this.readyState = 3; }
}

test('OGS signed-in session scopes credentials and accepts authoritative move events', async t => {
  let socket;
  const requests = [];
  const session = new OgsSession({
    makeSocket: () => (socket = new OgsSocket(command => command === 'gamelist/query' ? { results: [
      { ...board, id: 555 },
    ] } : {})),
    request: async (url, params) => {
      requests.push([url.pathname, params]);
      const set = { 'content-type': 'application/json' };
      if (url.pathname === '/api/v1/ui/config') {
        return new Response(JSON.stringify({ csrf_token: 'csrf' }), { headers: set });
      }
      if (url.pathname === '/api/v0/login') {
        assert.equal(params.headers.get('X-CSRFToken'), 'csrf');
        const { username, password } = JSON.parse(params.body);
        assert.deepEqual([username, password], ['Sora', 'fake-password']);
        return new Response(JSON.stringify({ user_jwt: 'fixture-jwt', user: board.players.black }), { headers: set });
      }
      return new Response(JSON.stringify({ results: [] }), { headers: set });
    },
  });
  t.after(() => session.disconnect());
  await session.action({ action: 'login', username: 'Sora', password: 'fake-password' });
  assert.equal(session.snapshot().user.name, 'Sora');
  assert.equal(session.snapshot().games.length, 1);
  assert.equal(socket.frames.find(frame => frame[0] === 'authenticate')[1].jwt, 'fixture-jwt');
  assert.doesNotMatch(JSON.stringify(session.snapshot()), /fixture-jwt|fake-password|csrf/);

  await session.action({ action: 'open', id: 555 });
  socket.push(['game/555/gamedata', board]);
  assert.equal(session.game.ownColor, 'B');
  const revision = session.game.revision;
  await session.action({ action: 'move', id: 555, revision, point: 20 });
  const move = socket.frames.find(frame => frame[0] === 'game/move');
  assert.deepEqual(move[1], { game_id: 555, move: 'cc' });
  assert.equal(session.game.moves.length, 0);
  socket.push(['game/555/move', { move_number: 1, move: [2, 2, 165] }]);
  socket.push(['game/555/clock', { current_player: 18, black_time: 60000, white_time: 60000 }]);
  assert.deepEqual(session.game.moves, [{ color: 'B', point: 20 }]);
  assert.equal(session.game.turn, 'W');
  await assert.rejects(session.action({ action: 'pass', id: 555, revision }), /position changed/);
  socket.push(['game/555/move', { move_number: 2, move: [6, 6] }]);
  socket.push(['game/555/move', { move_number: 2, move: [6, 6] }]);
  assert.equal(session.game.moves.length, 2);

  socket.push(['game/555/phase', 'stone removal']);
  await session.action({ action: 'mark', id: 555, revision: session.game.revision, stones: [20, 20] });
  assert.deepEqual(socket.frames.find(frame => frame[0] === 'game/removed_stones/set')[1],
    { game_id: 555, removed: true, stones: 'cc' });
  socket.push(['game/555/removed_stones', { all_removed: 'cc' }]);
  assert.deepEqual(session.game.dead, [20]);
  await session.action({ action: 'automatch', speed: 'live', size: 13, rankDiff: 3 });
  assert.equal(socket.frames.find(frame => frame[0] === 'automatch/find_match')[1].size_speed_options[0].size, '13x13');
  const { uuid } = session.search;
  await session.action({ action: 'cancelAutomatch' });
  socket.push(['automatch/cancel', { uuid }]);
  assert.equal(session.search, null);
  assert.equal(requests[1][0], '/api/v0/login');
});

test('OGS position supports free handicap and distinguishes score, timeout and void', () => {
  const game = fromGameData({ ...board, free_handicap_placement: true, handicap: 3,
    moves: [[2, 2], [6, 6], [6, 2], [-1, -1]] });
  assert.deepEqual(game.moves.map(move => move.color), ['B', 'B', 'B', 'W']);
  assert.equal(game.moves.at(-1).point, null);
  assert.equal(outcome({ winner: 21, outcome: '0.5 points' }, game), 'W+0.5');
  assert.equal(outcome({ winner: 18, outcome: 'Timeout' }, game), 'B+T');
  assert.equal(outcome({ winner: 18, outcome: 'Timeout', annulled: true }, game), 'Void');
  const expiration = Date.now() + 150000;
  const clocks = clockData({ current_player: 18, expiration,
    black_time: { thinking_time: 60, periods: 3, period_time: 30 }, white_time: { thinking_time: 52 } }, game);
  assert.equal(clocks.B.mainExpiration, expiration - 90000);
  assert.equal(clocks.W.expiration, null);
});

test('OGS browser sign-in uses one-time PKCE and leaves credentials out of snapshots', async t => {
  let authorization;
  let revoked = false;
  const session = new OgsSession({
    clientId: 'local-client',
    makeSocket: () => new OgsSocket(() => ({ results: [] })),
    request: async (url, params) => {
      const headers = { 'content-type': 'application/json' };
      if (url.pathname === '/oauth2/token/') {
        assert.equal(params.body.get('redirect_uri'), 'http://127.0.0.1:7171/?server=ogs');
        assert.equal(params.body.get('code'), 'code-from-ogs');
        assert.equal(createHash('sha256').update(params.body.get('code_verifier')).digest('base64url'),
          authorization.searchParams.get('code_challenge'));
        return new Response(JSON.stringify({ access_token: 'private-access', refresh_token: 'private-refresh' }), { headers });
      }
      if (url.pathname === '/api/v1/ui/config') {
        assert.equal(params.headers.get('Authorization'), 'Bearer private-access');
        return new Response(JSON.stringify({ user: board.players.black, user_jwt: 'private-jwt' }), { headers });
      }
      if (url.pathname === '/oauth2/revoke_token/') {
        revoked = true;
        return new Response('', { status: 200 });
      }
      return new Response(JSON.stringify({ results: [] }), { headers });
    },
  });
  t.after(() => session.disconnect());
  const started = await session.action({ action: 'oauthStart' }, 'http://127.0.0.1:7171');
  authorization = new URL(started.authorizationUrl);
  await assert.rejects(session.action({ action: 'oauthComplete', state: 'wrong', code: 'wrong' }), /expired/);
  const state = authorization.searchParams.get('state');
  await session.action({ action: 'oauthComplete', state, code: 'code-from-ogs' });
  assert.equal(session.user.name, 'Sora');
  assert.doesNotMatch(JSON.stringify(session.snapshot()), /private-|code-from-ogs/);
  await session.action({ action: 'logout' });
  assert.equal(revoked, true);
  await assert.rejects(session.action({ action: 'oauthComplete', state, code: 'code-from-ogs' }), /expired/);
});

class RelayFixture {
  queue = [];
  waiters = [];
  sent = [];

  async open() {
    this.push({ i: [18, 1, 0], s: ['GuestGo', 'en', 'private-guest-id', 'go'] });
    this.push({ i: [71, 4, 3, 103, 0, 1, 0], s: ['10+3m, 9', 'OtherGuest', ''] });
  }

  async read() {
    if (this.queue.length) return this.queue.splice(0);
    return new Promise(resolve => this.waiters.push(resolve));
  }

  async send(i, s) { this.sent.push({ i, s }); }
  close() { this.waiters.splice(0).forEach(resolve => resolve([])); }

  push(frame) {
    if (this.waiters.length) this.waiters.shift()([frame]);
    else this.queue.push(frame);
  }
}

test('OGS waits for the matching server event before reporting a canceled queue', async t => {
  const session = new OgsSession();
  t.after(() => session.disconnect());
  const socket = session.socket = new OgsSocket(() => ({}));
  session.status = 'online';
  session.user = { id: 18, name: 'Sora' };
  await new Promise(resolve => queueMicrotask(resolve));
  await session.action({ action: 'automatch', size: 19, speed: 'live', rankDiff: 4 });
  const { uuid } = session.search;
  await session.action({ action: 'cancelAutomatch' });
  assert.deepEqual(socket.frames.at(-1), ['automatch/cancel', { uuid }]);
  assert.equal(session.search.phase, 'canceling');
  session.receive(['automatch/entry', { uuid }]);
  session.receive(['automatch/cancel', { uuid: 'different-search' }]);
  assert.equal(session.search.phase, 'canceling');
  session.receive(['automatch/cancel', { uuid }]);
  assert.equal(session.search, null);
});

test('PlayOK keeps a game that starts while leaving a matchmaking table', async t => {
  const relay = new RelayFixture();
  const session = new PlayOkSession(() => relay);
  t.after(() => session.disconnect());
  await session.action({ action: 'login', guest: true });
  await session.action({ action: 'open', id: 103 });
  relay.send = async () => { await session.receive(relay, { i: [88, 103, 4, 1, 1] }); };
  await assert.rejects(session.action({ action: 'leave', id: 103 }), /game started/);
  assert.equal(session.snapshot().game.ownColor, 'W');
  assert.equal(session.snapshot().game.phase, 'playing');
});

test('PlayOK guest table seats the player, handles 9×9 moves and enters scoring', async t => {
  const relay = new RelayFixture();
  const session = new PlayOkSession(() => relay);
  const next = () => new Promise(resolve => setImmediate(resolve));
  t.after(() => session.disconnect());
  await session.action({ action: 'login', guest: true });
  assert.equal(session.snapshot().tables[0].size, 9);
  assert.doesNotMatch(JSON.stringify(session.snapshot()), /private-guest-id/);
  await session.action({ action: 'open', id: 103 });
  await session.action({ action: 'sit', id: 103, seat: 1 });
  assert.deepEqual(relay.sent.at(-1).i, [83, 103, 1]);
  relay.push({ i: [88, 103, 4, 1, 1] });
  relay.push({ i: [91, 103, 240] });
  relay.push({ i: [90, 103, 5, 1, 8, 1, 2350, -1, 2, 1, 2, 0, 490, 0, 470] });
  await next();
  assert.equal(session.game.ownColor, 'W');
  assert.equal(session.game.turn, 'W');
  assert.equal(session.game.clocks.B.seconds, 490);
  assert.equal(session.game.clocks.W.seconds, 470);
  assert.equal(session.game.moves[0].point, 30);
  await assert.rejects(session.action({ action: 'leave', id: 103 }), /Finish your current game/);
  await session.action({ action: 'move', id: 103, revision: session.game.revision, point: 40 });
  assert.deepEqual(relay.sent.at(-1).i.slice(0, 4), [92, 103, 0, 80]);
  assert.ok(relay.sent.at(-1).i[4] < 10, 'elapsed time is measured from receipt of the clock frame');
  await assert.rejects(session.action({ action: 'move', id: 103, revision: session.game.revision, point: 41 }), /confirm your previous/);
  relay.push({ i: [92, 103, 321] });
  relay.push({ i: [90, 103, 5, 1, 8, 5, 1, 0, 2, 1, 1, 20, 20] });
  await next();
  assert.equal(session.game.phase, 'scoring');
  await session.action({ action: 'done', id: 103, revision: session.game.revision });
  assert.deepEqual(relay.sent.at(-1).i.slice(0, 4), [92, 103, 0, 400]);
  relay.push({ i: [90, 103, 2, -1, -1, 2, 1, 1, 80, 100] });
  relay.push({ i: [95, 103], s: ['go1234555'] });
  await next();
  assert.equal(session.game.phase, 'finished');
  assert.equal(session.game.resultText, 'White wins');
  assert.equal(session.game.archive, 'go1234555');
  relay.push({ i: [95, 103], s: ['go', '(;GM[1]SZ[9]KM[5.5]RE[W+5.5];B[cc];W[ee];B[];W[])'] });
  await next();
  assert.match(session.game.sgf, /RE\[W\+5\.5\]/);
  assert.equal(session.game.result, 'W+5.5');
});

test('PlayOK preserves a partial record and restores the server-confirmed board on reconnect', async t => {
  const first = new RelayFixture();
  const resumed = new RelayFixture();
  resumed.open = async () => {
    await RelayFixture.prototype.open.call(resumed);
    resumed.push({ i: [88, 103, 4, 1, 1] });
    resumed.push({ i: [91, 103, 240, 321] });
    resumed.push({ i: [90, 103, 5, 0, 8, 1, 2350, -1, 1, 2, 470, 460] });
  };
  const connections = [first, resumed];
  const session = new PlayOkSession(() => connections.shift());
  t.after(() => session.disconnect());
  await session.action({ action: 'login', guest: true });
  await session.action({ action: 'open', id: 103 });
  await session.receive(first, { i: [88, 103, 4, 1, 1] });
  await session.receive(first, { i: [91, 103, 240] });

  session.lost(first, new Error('Connection closed'));
  const saved = session.snapshot().savedGame;
  assert.equal(saved.partial, true);
  assert.equal(saved.ownColor, 'W');
  assert.equal(saved.moves.length, 1);
  const { onlineSgf } = await import('../web/js/online-board.mjs');
  assert.match(onlineSgf(saved), /;B\[dd\]/);
  assert.doesNotMatch(onlineSgf(saved), /RE\[/);

  await session.action({ action: 'reconnect' });
  assert.equal(session.status, 'online');
  assert.equal(session.game.phase, 'playing');
  assert.equal(session.game.ownColor, 'W');
  assert.equal(session.game.moves.length, 2);
  assert.equal(session.snapshot().savedGame.moves.length, 1);
  assert.equal(resumed.sent.length, 0, 'do not reopen a table already restored during login');
});

test('PlayOK keeps saved moves after reconnect failure and sign-out', async t => {
  const first = new RelayFixture();
  const unavailable = new RelayFixture();
  unavailable.open = async () => { throw new Error('Network unavailable'); };
  const connections = [first, unavailable];
  const session = new PlayOkSession(() => connections.shift());
  t.after(() => session.disconnect());
  await session.action({ action: 'login', guest: true });
  await session.action({ action: 'open', id: 103 });
  await session.receive(first, { i: [88, 103, 4, 1, 1] });
  await session.receive(first, { i: [91, 103, 240] });
  session.lost(first, new Error('Connection closed'));
  await assert.rejects(session.action({ action: 'reconnect' }), /Network unavailable/);
  assert.equal(session.snapshot().game.moves.length, 1);
  await session.action({ action: 'logout' });
  assert.equal(session.snapshot().status, 'offline');
  assert.equal(session.snapshot().target, null);
  assert.equal(session.snapshot().game, null);
  assert.equal(session.snapshot().savedGame.moves.length, 1);
});

test('PlayOK shows both clocks from live table updates and ticks only the active seat', async () => {
  const { clockLabel } = await import('../web/js/online-board.mjs');
  const now = 100000;
  const blackTurn = [90, 179, 15, 0, 8, 3, 0, 1, 1898, -1, 7, -1, -1, 6, 0, 5, 0, 0,
    2, 1, 2, 0, 380, 0, 273];
  const whiteTurn = [90, 179, 15, 1, 8, 3, 0, 1, 1363, -1, 7, -1, -1, 6, 0, 5, 0, 0,
    2, 1, 2, 0, 378, 0, 273];
  const blackClocks = readPlayokState(blackTurn, 19, now).clocks;
  assert.equal(clockLabel(blackClocks.B, now), '6:20');
  assert.equal(clockLabel(blackClocks.B, now + 2000), '6:18');
  assert.equal(clockLabel(blackClocks.W, now + 2000), '4:33');
  const whiteClocks = readPlayokState(whiteTurn, 19, now + 2000).clocks;
  assert.equal(clockLabel(whiteClocks.B, now + 4000), '6:18');
  assert.equal(clockLabel(whiteClocks.W, now + 4000), '4:31');
});

test('PlayOK recognizes reordered clock fields, delayed starts, and status-only timers', async () => {
  const { clockLabel } = await import('../web/js/online-board.mjs');
  const now = 100000;
  const delayed = readPlayokState([90, 103, 6, 0, 8, 2, 50, -1, 25, 2, 2, 1, 10, 32, 20, 44], 19, now).clocks;
  assert.equal(clockLabel(delayed.B, now + 3000), '0:10 · 2s delay');
  assert.equal(clockLabel(delayed.B, now + 6000), '0:09');
  assert.equal(clockLabel(delayed.W, now + 6000), '0:20');
  const countUp = readPlayokState([90, 103, 5, 1, 8, 1, 26, 1, 1, 2, 90, 5], 19, now).clocks;
  assert.equal(clockLabel(countUp.W, now + 1500), '0:06');
  const status = readPlayokState([90, 103, 5, 1, 8, 1, 50, -4, 1, 1, 15, 25], 19, now).clocks;
  assert.deepEqual(status, {}, 'scores are never presented as clocks');
});

test('PlayOK distinguishes captures from normal coordinates and decodes dead group rows', () => {
  assert.deepEqual(decodeMoves([0, 2, 321, 1600, 1601], 9),
    [{ color: 'B', point: 0 }, { color: 'W', point: 40 }, { color: 'B', point: null }, { color: 'W', point: null }]);
  const state = readPlayokState([90, 103, 12, 1, 8, 5, 2, 0, 6, 5, 5, 0, 2, 0, 0, 2, 1, 1, 0, 0], 9);
  assert.equal(state.confirmScore, true);
  assert.deepEqual(state.dead, [0, 2, 10]);
  assert.equal(readPlayokState([90, 103, 2, -1, -1, 2, 1, 1, 80, 100], 9).turn, null);
});

test('OGS reconnect and sync wait for a fresh board before allowing actions', async t => {
  let socket;
  const session = new OgsSession({ makeSocket: () => (socket = new OgsSocket(() => ({}))) });
  t.after(() => session.disconnect());
  session.user = { id: 18 };
  session.http = {};
  await session.connect();
  await session.action({ action: 'open', id: 555 });
  socket.push(['game/555/gamedata', board]);
  const old = { id: 555, revision: session.game.revision };
  socket.dispatchEvent(new Event('close'));
  assert.equal(session.status, 'disconnected');
  await session.action({ action: 'reconnect' });
  assert.equal(session.snapshot().restoring, true);
  assert.ok(socket.frames.some(([type, data]) => type === 'game/connect' && data.game_id === 555));
  socket.push(['game/555/move', { move_number: 1, move: [2, 2] }]);
  socket.push(['game/111/gamedata', board]);
  assert.equal(session.game.moves.length, 0);
  for (const action of ['move', 'pass', 'undo', 'resign', 'automatch', 'challenge', 'accept']) {
    await assert.rejects(session.action({ action, ...old, point: 20 }), /restore/);
  }
  assert.ok(!socket.frames.some(([type]) => type === 'game/move'));
  socket.push(['game/555/gamedata', { ...board, moves: [[2, 2], [6, 6]] }]);
  assert.equal(session.snapshot().restoring, false);
  assert.equal(session.game.moves.length, 2);
  await assert.rejects(session.action({ action: 'pass', ...old }), /position changed/);
  await session.action({ action: 'sync' });
  socket.push(['game/555/error', 'Retry']);
  assert.equal(session.snapshot().restoring, true);
  await session.action({ action: 'sync' });
  socket.push(['game/555/gamedata', board]);
  await session.action({ action: 'pass', id: 555, revision: session.game.revision });
  assert.equal(socket.frames.filter(([type]) => type === 'game/move').length, 1);
});

test('OGS locks an announced match before gamedata, then clears the lock on logout', async t => {
  const session = new OgsSession({ makeSocket: () => new OgsSocket(() => ({})) });
  t.after(() => session.disconnect());
  session.user = { id: 18 };
  await session.connect();
  session.receive(['automatch/start', { game_id: 555 }]);
  assert.equal(session.snapshot().restoring, true);
  assert.equal(session.game, null);
  await assert.rejects(session.action({ action: 'automatch' }), /restore/);
  await session.action({ action: 'logout' });
  assert.equal(session.snapshot().restoring, false);
});
