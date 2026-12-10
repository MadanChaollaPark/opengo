'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { KgsSession } = require('../server/kgs');
const { KgsGame } = require('../server/kgs-game');

const players = { black: { name: 'KgsPlayer', rank: '3k' }, white: { name: 'Opponent', rank: '4k' } };
const property = (nodeId, prop) => ({ type: 'PROP_ADDED', nodeId, prop });
const move = (from, to, color, loc) => [
  { type: 'CHILD_ADDED', nodeId: from, childNodeId: to },
  property(to, { name: 'MOVE', color, loc }),
  { type: 'ACTIVATED', nodeId: to, prevNodeId: from },
];
const joined = {
  type: 'GAME_JOIN', channelId: 41, gameSummary: { players, size: 9 },
  sgfEvents: [property(1, { name: 'RULES', rules: 'japanese', size: 9, komi: 6.5 })],
  actions: [{ action: 'MOVE', user: players.black }],
};

function service() {
  const queued = [];
  let waiting;
  const messages = (...frames) => {
    if (waiting) {
      const resolve = waiting;
      waiting = null;
      resolve(Response.json({ messages: frames }));
    } else queued.push(...frames);
  };
  const posts = [];
  const request = async (url, init) => {
    assert.equal(url.href, 'https://www.gokgs.com/json-cors/access');
    if (init.method === 'POST') {
      const frame = JSON.parse(init.body);
      posts.push(frame);
      if (frame.type === 'LOGIN') {
        messages({ type: 'HELLO' }, { type: 'LOGIN_SUCCESS', you: players.black });
        return new Response('', { headers: { 'Set-Cookie': 'JSESSIONID=fixture; Path=/' } });
      }
      assert.equal(init.headers.get('Cookie'), 'JSESSIONID=fixture');
      return new Response('');
    }
    assert.equal(init.headers.get('Cookie'), 'JSESSIONID=fixture');
    if (queued.length) return Response.json({ messages: queued.splice(0) });
    return new Promise((resolve, reject) => {
      waiting = resolve;
      init.signal.addEventListener('abort', () => { waiting = null; reject(init.signal.reason); }, { once: true });
    });
  };
  return { request, messages, posts };
}

const tick = () => new Promise(resolve => setImmediate(resolve));

test('KGS preserves its login cookie, loads a live board and sends an authoritative move', async t => {
  const { request, messages, posts } = service();
  const session = new KgsSession(request);
  t.after(() => session.disconnect());
  await session.action({ action: 'login', username: 'KgsPlayer', password: 'fixture-password' });
  assert.equal(session.snapshot().user.name, 'KgsPlayer');
  assert.deepEqual(posts.slice(0, 2).map(message => message.type), ['LOGIN', 'GLOBAL_LIST_JOIN_REQUEST']);
  assert.doesNotMatch(JSON.stringify(session.snapshot()), /fixture-password|JSESSIONID/);
  messages({ type: 'GLOBAL_GAMES_JOIN', channelId: 7, games: [
    { channelId: 41, gameType: 'ranked', size: 9, players, moveNum: 0 },
    { channelId: 42, gameType: 'ranked', size: 9, players, private: true },
  ] });
  await tick();
  assert.deepEqual(session.snapshot().games.map(game => game.id), [41]);

  await session.action({ action: 'open', id: 41 });
  messages(joined);
  await tick();
  const game = session.snapshot().game;
  assert.equal(game.canMove, true);
  await session.action({ action: 'move', id: 41, revision: game.revision, point: 20 });
  assert.deepEqual(posts.at(-1), { type: 'GAME_MOVE', channelId: 41, loc: { x: 2, y: 2 } });
  assert.equal(session.snapshot().game.moves.length, 0);
  await assert.rejects(session.action({ action: 'pass', id: 41, revision: game.revision }), /board changed/);
  messages({ type: 'GAME_UPDATE', channelId: 41, sgfEvents: move(1, 2, 'black', { x: 2, y: 2 }) },
    { type: 'GAME_STATE', channelId: 41, actions: [{ action: 'MOVE', user: players.white }] });
  await tick();
  assert.deepEqual(session.snapshot().game.moves, [{ color: 'B', point: 20 }]);
  assert.equal(session.snapshot().game.turn, 'W');
  assert.equal(session.snapshot().game.canMove, false);
});

test('KGS sends its Automatch preferences and opens the game selected by KGS', async t => {
  const { request, messages, posts } = service();
  const session = new KgsSession(request);
  t.after(() => session.disconnect());
  await session.action({ action: 'login', username: 'KgsPlayer', password: 'fixture-password' });
  await session.action({ action: 'automatch', estimate: '3k' });
  assert.equal(posts.at(-1).type, 'AUTOMATCH_CREATE');
  assert.equal(posts.at(-1).estimatedRank, '3k');
  await session.action({ action: 'cancelAutomatch' });
  assert.equal(posts.at(-1).type, 'AUTOMATCH_CANCEL');
  assert.equal(session.snapshot().search, null);
  await session.action({ action: 'automatch' });
  messages({ type: 'AUTOMATCH_STATUS', enabled: false }, joined);
  await tick();
  assert.equal(session.snapshot().search, null);
  assert.equal(session.snapshot().game.ownColor, 'B');
});

test('KGS replays the active variation and preserves dead groups and result', () => {
  const game = new KgsGame(joined);
  game.update({ type: 'GAME_UPDATE', sgfEvents: [
    ...move(1, 2, 'black', { x: 2, y: 2 }),
    ...move(2, 3, 'white', { x: 3, y: 3 }),
    ...move(2, 4, 'white', 'PASS'),
    property(4, { name: 'DEAD', loc: { x: 2, y: 2 } }),
  ] });
  game.update({ type: 'GAME_STATE', actions: [{ action: 'SCORE', user: players.black }], doneId: 7 });
  const board = game.snapshot('KgsPlayer');
  assert.equal(board.phase, 'scoring');
  assert.deepEqual(board.moves, [{ color: 'B', point: 20 }, { color: 'W', point: null }]);
  assert.deepEqual(board.dead, [20]);
  game.update({ type: 'GAME_OVER', score: 'W+RESIGN' });
  assert.equal(game.snapshot('KgsPlayer').result, 'W+R');
});
