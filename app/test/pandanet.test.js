'use strict';

const assert = require('node:assert/strict');
const net = require('node:net');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { createServer } = require('../server/server');
const { PandanetSession } = require('../server/pandanet');
const { TelnetLines, gameEnding, matchOffer, matchPreset, playerListRow, roomListRow,
  pairTeams, nextPairPlayer } = require('../server/pandanet-protocol');

const reply = (...lines) => lines.concat('1 5', '').join('\r\n');
const boardHeader = '15 Game 61 I: OtherGo (0 530 -1) vs PlayerGo (0 535 -1)';
const listing = '7 [61] OtherGo [ 3k*] vs. PlayerGo [ 3k*] (%s 9 0 6.5 10 I) ( 0)';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function until(read, condition) {
  for (let i = 0; i < 200; i++) {
    const value = await read();
    if (condition(value)) return value;
    await delay(30);
  }
  assert.fail('Pandanet fixture did not reach the expected state');
}

test('decodes fragmented IGS sign-in prompts, Telnet options and UTF-8', () => {
  const lines = [], negotiation = [];
  const client = new TelnetLines(line => lines.push(line), bytes => negotiation.push([...bytes]));
  for (const byte of Buffer.concat([Buffer.from([255, 251, 1]), Buffer.from('Login: Password: ')])) {
    client.add(Buffer.from([byte]));
  }
  for (const byte of Buffer.from('\r\n9 한글\r\n1 5\r\n')) client.add(Buffer.from([byte]));
  assert.deepEqual(negotiation, [[255, 254, 1]]);
  assert.deepEqual(lines, ['Login:', 'Password:', '9 한글', '1 5']);
});

test('parses current IGS scoring and modern or classic challenges', () => {
  assert.deepEqual(gameEnding('{Game 61: OtherGo vs PlayerGo: W 43.5 B 68}'),
    { id: 61, white: 'OtherGo', black: 'PlayerGo', result: 'B+24.5' });
  assert.equal(gameEnding('{Game 61: OtherGo vs PlayerGo: Black forfeits on time.}').result, 'W+T');
  assert.equal(gameEnding('{Game 61: OtherGo vs PlayerGo: White resigns.}').result, 'B+R');
  assert.equal(gameEnding('{Game 61: OtherGo vs PlayerGo has adjourned.}').adjourned, true);
  assert.equal(matchOffer('Use <match OtherGo B 9 10 5> or <decline OtherGo> to respond.').color, 'B');
  assert.equal(matchOffer('Use <nmatch PlayerGo W 0 19 60 600 25 0 0 0> to respond.').kind, 'nmatch');
  assert.equal(matchOffer('Use <nmatch PlayerGo N 0 19 60 600 25 0 0 0> to respond.').color, 'N');
  assert.equal(matchOffer('Use <match OtherGo B 9 10 pass> to respond.'), null);
  assert.deepEqual(playerListRow('PlayerGo  Search for games!  South Korea  3k*  36/ 14 - - 1m -! default'),
    { name: 'PlayerGo', rank: '3k*', wins: 36, losses: 14, available: true, looking: true });
  assert.equal(playerListRow('OtherGo <None> USA 12k+ 136/86 - - 0s -- default T BWN 0-9 19-19').modern, true);
  assert.deepEqual(roomListRow('ROOM 83: Beginners(Robots);F;名;9;1;10;1,9,60,600,30,25,10,60,0'),
    { id: 83, name: 'Beginners(Robots)', size: 9 });
  assert.equal(roomListRow('ROOM 96: Internal;X;内部;19;50;0'), null);
  assert.deepEqual(matchPreset('CONFIG_LIST 2 60 300 25 0 0'), { id: 2, main: 60, overtime: 300, stones: 25 });
});

test('loads server-managed contacts and a Pandanet player profile', async () => {
  const session = new PandanetSession();
  session.status = 'online';
  session.name = 'PlayerGo';
  const tagged = (code, content) => ({ code, content });
  const issued = [];
  session.command = async command => {
    issued.push(command);
    if (command === 'friend start') {
      session.onLine('57 INFO: Friend mode started.');
      session.onLine('57 FriendGo 3k Online');
    }
    if (command === 'refuse list') {
      session.onLine('70 REFUSE LIST MutedGo 1 1');
      session.onLine('70 REFUSE LIST <END>');
    }
    if (command === 'stats FriendGo') return [
      tagged(9, 'Player: FriendGo'), tagged(9, 'Rank: 3k'), tagged(9, 'Wins: 20'), tagged(9, 'Losses: 10'),
      tagged(9, 'Rating: 27.2'), tagged(9, 'Rated Games: 18'),
    ];
    return [];
  };
  await session.action({ action: 'contacts' });
  assert.deepEqual(session.snapshot().friends, ['friendgo']);
  assert.deepEqual(session.snapshot().ignored, ['mutedgo']);
  await session.action({ action: 'findPlayer', name: 'FriendGo' });
  assert.deepEqual(session.snapshot().profile,
    { name: 'FriendGo', rank: '3k', wins: 20, losses: 10, rating: '27.2', ratedGames: 18 });
  await session.action({ action: 'contact', group: 'refuse', name: 'MutedGo', add: false });
  assert.equal(issued.at(-1), 'refuse del MutedGo');
  assert.deepEqual(session.snapshot().ignored, []);
});

test('Pair Go rotates both team seats and cancels its own matchmaking queue', async () => {
  const teams = pairTeams('B W B W...: BlackOne*, WhiteOne, BlackTwo, WhiteTwo');
  const game = { teams, moves: [] };
  for (const [color, name] of [['B', 'BlackOne'], ['W', 'WhiteOne'], ['B', 'BlackTwo'], ['W', 'WhiteTwo'], ['B', 'BlackOne']]) {
    assert.equal(nextPairPlayer(game), name);
    game.moves.push({ color });
  }
  const issued = [];
  const session = new PandanetSession();
  session.status = 'online';
  session.name = 'BlackTwo';
  session.command = async command => { issued.push(command); return []; };
  await session.action({ action: 'pairAutomatch', size: 13, weaker: 4, stronger: 2 });
  assert.equal(session.search.mode, 'pair');
  await session.action({ action: 'cancelAutomatch' });
  assert.deepEqual(issued, ['pairseek entry - 0 13 4 2', 'pairseek entry_cancel']);
  assert.equal(session.search, null);
});

test('shared Pandanet review accepts server nodes and protects controller-only moves', async () => {
  const session = new PandanetSession();
  session.status = 'online';
  session.name = 'PlayerGo';
  const commands = [];
  session.command = async command => {
    commands.push(command);
    if (command === 'review create 9') {
      session.onLine('56 CREATE 128');
      session.onLine('56 DATA 128');
      session.onLine('56 BOARDSIZE 128 9');
      session.onLine('56 NODE 128 1 0 0 0');
    } else if (command.startsWith('review addnode')) session.onLine('56 NODE 128 2 1 3 4');
    else if (command === 'review quit 128') session.onLine('56 GOODBYE 128');
    return [];
  };
  await session.action({ action: 'createReview', size: 9 });
  let review = session.snapshot().review;
  assert.equal(review.width, 9);
  assert.equal(review.ownColor, 'B');
  await session.action({ action: 'reviewMove', id: 128, revision: review.revision, point: 29 });
  assert.equal(commands.at(-1), 'review addnode 128 1 3 4');
  review = session.snapshot().review;
  assert.deepEqual(review.moves, [{ color: 'B', point: 29 }]);
  assert.equal(review.ownColor, 'W');
  session.onLine('56 CONTROL 128 GuestReview');
  await assert.rejects(session.action({ action: 'reviewPass', id: 128, revision: review.revision }), /controller/);
  await session.action({ action: 'reviewClose', id: 128 });
  assert.equal(session.snapshot().review.phase, 'finished');
});

test('signed-in challenge, acknowledged moves, scoring and Studio handoff over HTTP and TCP', async t => {
  const commands = [];
  let serverSocket;
  let playing = false;
  const history = [];
  const remote = net.createServer(socket => {
    serverSocket = socket;
    socket.write('Welcome to IGS\r\nLog');
    setImmediate(() => socket.write('in: '));
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', data => {
      buffer += data;
      const parts = buffer.split('\n');
      buffer = parts.pop();
      for (const part of parts) {
        const command = part.trim();
        commands.push(command);
        if (command === 'PlayerGo') socket.write('Password: ');
        else if (command === 'testonly1') socket.write('You have entered IGS\r\n#> ');
        else if (command === 'toggle client on') socket.write(reply('9 Set client to be True.'));
        else if (command === 'games') socket.write(playing ? reply(listing.replace('%s', history.length)) : reply());
        else if (command === 'user') socket.write(reply('42 PlayerGo <None> South Korea 3k* 36/ 14 - - 1s -! default'));
        else if (command === 'seek config_list') socket.write(reply('63 CONFIG_LIST 2 60 300 25 0 0', '63 CONFIG_LIST_END'));
        else if (command === 'seek entry_cancel') socket.write(reply('63 ENTRY_CANCEL'));
        else if (command === 'stored PlayerGo') socket.write(reply('23 OtherGo-PlayerGo'));
        else if (command === 'match OtherGo B 9 10 5') {
          playing = true;
          socket.write(reply('9 Creating match [61] with OtherGo.'));
        } else if (command === 'games 61') socket.write(reply(listing.replace('%s', history.length)));
        else if (command === 'moves 61') socket.write(reply(boardHeader, ...history));
        else if (command === 'D4') {
          history.push('15 0(B): D4');
          socket.write(reply(boardHeader, history.at(-1)));
          setTimeout(() => {
            if (socket.destroyed) return;
            // IGS can commit an opponent move without pushing it. The timed
            // board refresh must pick it up without manual intervention.
            history.push('15 1(W): F6');
          }, 25);
        } else if (command === 'pass') {
          const color = history.length % 2 ? 'W' : 'B';
          history.push(`15 ${history.length}(${color}): Pass`);
          if (history.length === 3) history.push('15 3(W): Pass');
          socket.write(reply(boardHeader, ...history.slice(color === 'B' && history.length === 4 ? -2 : -1),
            ...(history.length === 5 ? ['9 You can check your score with the score command, type \'done\' when finished.'] : [])));
        } else if (command === 'F6') socket.write(reply('49 Game 61 PlayerGo is removing @ F6'));
        else if (command === 'done') {
          playing = false;
          socket.write(reply('9 PlayerGo has typed done.', '21 {Game 61: OtherGo vs PlayerGo: W 6.5 B 9}'));
        } else socket.write(reply());
      }
    });
  });
  const remotePort = await listen(remote);
  const pandanet = new PandanetSession(() => net.createConnection(remotePort, '127.0.0.1'));
  const app = createServer({ pandanet });
  t.after(async () => {
    await app.close();
    serverSocket?.destroy();
    await new Promise(resolve => remote.close(resolve));
  });
  const url = 'http://127.0.0.1:' + (await listen(app.server)) + '/api/pandanet';
  const read = async () => (await fetch(url)).json();
  const request = (action, options, headers) => fetch(url, { method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify({ action, ...options }) });
  const send = async (action, options) => {
    const response = await request(action, options);
    const body = await response.json();
    assert.equal(response.status, 200, body.error);
    return body;
  };

  const credentials = { username: 'PlayerGo', password: 'testonly1', allowPlaintext: true };
  assert.equal((await request('login', credentials, { Origin: 'https://example.org' })).status, 403);
  assert.equal((await request('login', { ...credentials, allowPlaintext: false })).status, 400);
  await send('login', credentials);
  assert.equal((await until(read, state => state.players.length)).name, 'PlayerGo');
  assert(!JSON.stringify(await read()).includes(credentials.password));
  assert.equal((await send('matchPresets')).matchPresets[0].id, 2);
  const entry = await send('automatch', { preset: 2, weaker: 3, stronger: 4, rated: true });
  assert.equal(entry.search.phase, 'searching');
  assert(commands.includes('seek entry 2 19 3 4 1'));
  assert.equal((await send('cancelAutomatch')).search, null);
  assert.deepEqual((await send('stored')).stored, ['OtherGo-PlayerGo']);
  assert.equal((await request('resume', { record: 'OtherGo-GuestGo' })).status, 400);
  await send('chat', { scope: 'direct', to: 'OtherGo', text: 'Hello' });
  serverSocket.write('24 *OtherGo*: Good luck!\r\n');
  const messages = await until(read, state => state.messages.length === 2);
  assert.equal(messages.messages[1].text, 'Good luck!');
  assert.equal((await request('chat', { scope: 'direct', to: 'OtherGo', text: 'Hello\npass' })).status, 400);
  await send('challenge', { name: 'OtherGo', color: 'B', size: 9, main: 10, overtime: 5 });
  const open = await until(read, state => state.game?.phase === 'playing');
  assert.equal(open.game.ownColor, 'B');
  assert.equal(open.game.moves.length, 0);
  const play = (action, options, state) => send(action, { id: 61, revision: state.game.revision, ...options });
  let state = await play('move', { point: 'D4' }, open);
  state = await until(read, current => current.game.moves.length >= 2);
  assert.deepEqual(state.game.moves.map(move => move.value), ['D4', 'F6']);
  assert.equal((await request('move', { id: 61, revision: open.game.revision, point: 'A1' })).status, 409);
  state = await play('pass', {}, state);
  state = await play('pass', {}, state);
  assert.equal(state.game.phase, 'scoring');
  assert.equal(state.finished, null);
  state = await play('mark', { point: 'F6' }, state);
  assert.deepEqual(state.game.dead, ['F6']);
  state = await play('done', {}, state);
  assert.equal(state.game.phase, 'finished');
  assert.equal(state.finished.result, 'B+2.5');
  assert.equal(state.finished.moves.length, 5);
  assert(!commands.includes('A1'));

  const { completedPandanetSgf, pandanetRecord, resultsPercent } = await import('../web/js/pandanet-game.mjs');
  const { parseSgf } = await import('../web/js/sgf.mjs');
  const sgf = completedPandanetSgf(state.finished);
  assert.equal(parseSgf(sgf)[0].props.RE[0], 'B+2.5');
  assert.equal(pandanetRecord(state.finished).position.moveCount, 5);
  assert.equal(resultsPercent(state.players[0]), '72.0%');
});

test('handicap setup, passes and turn color use the existing Go engine', async () => {
  const { completedPandanetSgf, pandanetRecord, resultsPercent } = await import('../web/js/pandanet-game.mjs');
  const game = { size: 19, handicap: 3, komi: -5.5, black: 'PlayerGo', white: 'OtherGo', ownColor: 'W',
    phase: 'playing', completeHistory: true, moves: [{ index: 0, color: 'B', handicap: 3 },
      { index: 1, color: 'W', value: 'C17' }, { index: 2, color: 'B', value: 'pass' }] };
  const { root, position } = pandanetRecord(game);
  assert.equal(root.props.AB.length, 3);
  assert.deepEqual(root.props.PL, ['W']);
  assert.equal(position.moveCount, 2);
  assert.equal(position.next, 2);
  assert.equal(completedPandanetSgf(game), null);
  assert.equal(resultsPercent({ wins: 0, losses: 0 }), '—');
});
