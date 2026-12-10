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
  await session.action({ action: 'cancelAutomatch' });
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
  relay.push({ i: [90, 103, 5, 1, 8, 1, 4500, -1, 2, 1, 1, 490, 470] });
  await next();
  assert.equal(session.game.ownColor, 'W');
  assert.equal(session.game.turn, 'W');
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

test('PlayOK distinguishes captures from normal coordinates and decodes dead group rows', () => {
  assert.deepEqual(decodeMoves([0, 2, 321, 1600, 1601], 9),
    [{ color: 'B', point: 0 }, { color: 'W', point: 40 }, { color: 'B', point: null }, { color: 'W', point: null }]);
  const state = readPlayokState([90, 103, 12, 1, 8, 5, 2, 0, 6, 5, 5, 0, 2, 0, 0, 2, 1, 1, 0, 0], 9);
  assert.equal(state.confirmScore, true);
  assert.deepEqual(state.dead, [0, 2, 10]);
  assert.equal(readPlayokState([90, 103, 2, -1, -1, 2, 1, 1, 80, 100], 9).turn, null);
});
