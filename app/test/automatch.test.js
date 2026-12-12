'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const signedIn = {
  pandanet: { status: 'online', matchPresets: [{ id: 2 }] },
  ogs: { status: 'online', user: { id: 1 } },
  playok: { status: 'online', user: { name: 'Guest' }, tables: [] },
  kgs: { status: 'offline' },
};

async function testSearch(react, callbacks = {}, overrides = {}, options = {}) {
  const { runAutomatch } = await import('../web/js/automatch.mjs');
  const controller = new AbortController();
  const actions = [];
  const matches = [];
  const late = [];
  const statuses = [];
  const states = structuredClone(signedIn);
  Object.assign(states, structuredClone(overrides));
  await runAutomatch({
    ...options, interval: 2, settleDelay: 20, timeout: 1000, signal: controller.signal,
    call: async (provider, { body } = {}) => {
      if (body) actions.push([provider, body.action]);
      await react(provider, body, states, controller);
      return structuredClone(states[provider]);
    },
    onMatch: provider => { matches.push(provider); callbacks.match?.(provider, states); },
    onLateMatch: provider => late.push(provider),
    onStatus: status => statuses.push(status),
  });
  return { actions, matches, late, statuses };
}

const queued = { phase: 'searching' };
function nativeQueues(provider, body, states) {
  if (body?.action === 'automatch') states[provider].search = queued;
  if (body?.action === 'cancelAutomatch') states[provider].search = null;
}

test('dashboard opens the first OGS match and cancels the Pandanet search', async () => {
  const result = await testSearch((provider, body, states) => {
    nativeQueues(provider, body, states);
    if (provider === 'ogs' && !body && states.ogs.search) {
      states.ogs.search = null;
      states.ogs.target = 123;
      states.ogs.message = 'OGS found an opponent.';
    }
  });
  assert.deepEqual(result.matches, ['ogs']);
  assert.deepEqual(result.actions, [['pandanet', 'automatch'], ['ogs', 'automatch'], ['pandanet', 'cancelAutomatch']]);
});

test('PlayOK skips rated tables and opens the first confirmed unrated guest game', async () => {
  const openSeat = { blackSeat: true, whiteSeat: false, black: 'Opponent', white: '', running: false };
  const result = await testSearch((provider, body, states) => {
    nativeQueues(provider, body, states);
    if (provider !== 'playok') return;
    const state = states.playok;
    if (body?.action === 'open') {
      assert.equal(body.id, 10);
      state.target = body.id;
      state.game = { id: body.id, rated: false, phase: 'waiting' };
    }
    if (body?.action === 'sit') {
      assert.equal(body.seat, 1);
      state.game.ownColor = 'W';
      state.tables[1].whiteSeat = true;
    }
    if (body?.action === 'ready') state.game.phase = 'playing';
  }, {}, { playok: { ...signedIn.playok, tables: [
    { ...openSeat, id: 9, settings: '5 min, 19' },
    { ...openSeat, id: 10, settings: '5 min, 19, x' },
  ] } });
  assert.deepEqual(result.matches, ['playok']);
  assert.deepEqual(result.actions.filter(([name]) => name === 'playok'),
    [['playok', 'open'], ['playok', 'sit'], ['playok', 'ready']]);
  assert.ok(result.actions.some(([name, action]) => name === 'ogs' && action === 'cancelAutomatch'));
  assert.ok(result.actions.some(([name, action]) => name === 'pandanet' && action === 'cancelAutomatch'));
});

test('canceling safely leaves a waiting PlayOK table and surfaces a late Pandanet match', async () => {
  const result = await testSearch((provider, body, states, controller) => {
    nativeQueues(provider, body, states);
    if (provider === 'playok' && body?.action === 'open') {
      states.playok.target = body.id;
      states.playok.game = { id: body.id, rated: false, phase: 'waiting' };
      controller.abort();
    }
    if (provider === 'playok' && body?.action === 'leave') {
      states.playok.target = null;
      states.playok.game = null;
    }
    if (provider === 'pandanet' && body?.action === 'cancelAutomatch') {
      states.pandanet.search = { phase: 'found' };
    }
  }, {}, { playok: { ...signedIn.playok, tables: [
    { id: 10, blackSeat: true, whiteSeat: false, black: 'Opponent', white: '', settings: '5 min, 19, x' },
  ] } });
  assert.deepEqual(result.matches, []);
  assert.deepEqual(result.late, ['pandanet']);
  assert.ok(result.actions.some(([name, action]) => name === 'playok' && action === 'leave'));
  assert.ok(result.actions.some(([name, action]) => name === 'ogs' && action === 'cancelAutomatch'));
});

test('a signed-in KGS account can win dashboard Automatch', async () => {
  const result = await testSearch((provider, body, states) => {
    nativeQueues(provider, body, states);
    if (provider === 'kgs' && !body && states.kgs.search) {
      states.kgs.search = null;
      states.kgs.target = 51;
      states.kgs.game = { id: 51, ownColor: 'W', phase: 'playing' };
    }
  }, {}, { kgs: { status: 'online', user: { name: 'KgsPlayer', rank: '3k' } } });
  assert.deepEqual(result.matches, ['kgs']);
  assert.ok(result.actions.some(([name, action]) => name === 'ogs' && action === 'cancelAutomatch'));
  assert.ok(result.actions.some(([name, action]) => name === 'pandanet' && action === 'cancelAutomatch'));
});

test('Automatch cancels all losing queues when one start is delayed and another response is lost', async () => {
  let finishKgsStart;
  const kgsStart = new Promise(resolve => { finishKgsStart = resolve; });
  let kgsCancels = 0;
  const result = await testSearch(async (provider, body, states) => {
    nativeQueues(provider, body, states);
    if (provider === 'pandanet' && body?.action === 'automatch') throw new Error('Response lost');
    if (provider === 'kgs' && body?.action === 'automatch') await kgsStart;
    if (provider === 'kgs' && body?.action === 'cancelAutomatch' && ++kgsCancels === 1) {
      states.kgs.search = { phase: 'canceling' };
    }
    if (provider === 'ogs' && !body && states.ogs.search) {
      states.ogs.search = null;
      states.ogs.target = 123;
      states.ogs.message = 'OGS found an opponent.';
    }
  }, { match: () => finishKgsStart() }, { kgs: { status: 'online', user: { rank: '3k' } } });
  assert.deepEqual(result.matches, ['ogs']);
  assert.ok(result.actions.some(([provider, action]) => provider === 'pandanet' && action === 'cancelAutomatch'));
  assert.equal(kgsCancels, 2);
  assert.match(result.statuses.at(-1), /Other searches closed/);
});

test('Automatch surfaces a late game and names a provider that never confirms cancellation', async () => {
  const result = await testSearch((provider, body, states) => {
    nativeQueues(provider, body, states);
    if (provider === 'ogs' && !body && states.ogs.search) {
      states.ogs.search = null;
      states.ogs.target = 123;
      states.ogs.message = 'OGS found an opponent.';
    }
    if (provider === 'pandanet' && body?.action === 'cancelAutomatch') states.pandanet.search = { phase: 'found' };
    if (provider === 'kgs' && body?.action === 'cancelAutomatch') states.kgs.search = { phase: 'canceling' };
  }, {}, { kgs: { status: 'online', user: { rank: '3k' } } });
  assert.deepEqual(result.matches, ['ogs']);
  assert.deepEqual(result.late, ['pandanet']);
  assert.match(result.statuses.at(-1), /Could not confirm cancellation on KGS Go Server/);
});

const interruptedPlayok = { ...signedIn.playok, status: 'disconnected', target: 179,
  game: { id: 179, ownColor: 'W', phase: 'playing' } };

test('dashboard returns to a still-active PlayOK game without joining any other queue', async () => {
  const result = await testSearch((provider, body, states) => {
    if (provider === 'playok' && body?.action === 'reconnect') states.playok.status = 'online';
  }, {}, { playok: interruptedPlayok });
  assert.deepEqual(result.matches, ['playok']);
  assert.deepEqual(result.actions, [['playok', 'reconnect']]);
});

test('a failed reconnect cannot silently start a second game on a different server', async () => {
  const result = await testSearch((provider, body) => {
    if (provider === 'playok' && body?.action === 'reconnect') throw new Error('PlayOK unavailable');
  }, {}, { playok: interruptedPlayok });
  assert.deepEqual(result.matches, []);
  assert.deepEqual(result.actions, [['playok', 'reconnect']]);
  assert.match(result.statuses.at(-1), /may still be active/);
});

test('Pandanet toolbar honors the open form and never seats a PlayOK guest or enters another queue', async () => {
  const pandanetOptions = { preset: 2, weaker: 0, stronger: 2, rated: true };
  const result = await testSearch((provider, body, states, controller) => {
    if (body?.action === 'automatch') {
      const { requestId, ...settings } = body;
      assert.ok(requestId);
      assert.deepEqual(settings, { action: 'automatch', ...pandanetOptions });
      controller.abort();
    }
    nativeQueues(provider, body, states);
  }, {}, { playok: { status: 'offline' } }, { pandanetOnly: true, pandanetOptions });
  assert.deepEqual(result.actions, [['pandanet', 'automatch'], ['pandanet', 'cancelAutomatch']]);
  assert.equal(result.statuses.at(-1), 'Automatch canceled.');
});

test('Pandanet can reopen a game number from a previous finished game', async () => {
  const result = await testSearch((provider, body, states) => {
    if (body?.action === 'automatch') states.pandanet.game.phase = 'playing';
  }, {}, { pandanet: { ...signedIn.pandanet, game: { id: 44, ownColor: 'W', phase: 'finished' } } },
  { pandanetOnly: true });
  assert.deepEqual(result.matches, ['pandanet']);
});

test('dashboard leaves the recovered idle PlayOK table and can match at a new one', async () => {
  const result = await testSearch((provider, body, states) => {
    if (provider !== 'playok') return;
    const state = states.playok;
    if (body?.action === 'reconnect') {
      state.status = 'online';
      state.game.phase = 'finished';
      state.tables = [{ id: 190, blackSeat: true, whiteSeat: false, black: 'Opponent', white: '',
        settings: '5 min, 19, x', running: false }];
    }
    if (body?.action === 'leave') {
      assert.equal(body.id, 179);
      state.target = null;
      state.game = null;
    }
    if (body?.action === 'open') {
      assert.equal(body.id, 190);
      state.target = 190;
      state.game = { id: 190, rated: false, phase: 'waiting' };
    }
    if (body?.action === 'sit') {
      state.game.ownColor = 'W';
      state.tables[0].whiteSeat = true;
    }
    if (body?.action === 'ready') state.game.phase = 'playing';
  }, {}, { playok: interruptedPlayok });
  assert.deepEqual(result.matches, ['playok']);
  assert.deepEqual(result.actions.filter(([name]) => name === 'playok'),
    [['playok', 'reconnect'], ['playok', 'leave'], ['playok', 'open'], ['playok', 'sit'], ['playok', 'ready']]);
});

test('an existing manual queue is left alone', async () => {
  const result = await testSearch(() => {}, {}, { ogs: { ...signedIn.ogs, search: queued } });
  assert.deepEqual(result.actions, []);
  assert.match(result.statuses.at(-1), /Finish or cancel the current request on Online Go Server/);
});

test('dashboard waits when OGS is restoring a game with no board yet', async () => {
  const result = await testSearch(() => {}, {}, { ogs: { status: 'online', target: 555, restoring: true } });
  assert.deepEqual(result.actions, []);
  assert.match(result.statuses.at(-1), /restore the current board/);
});

test('OGS match is recognized before the board arrives even if its status text changes', async () => {
  const result = await testSearch((provider, body, states) => {
    nativeQueues(provider, body, states);
    if (provider === 'ogs' && !body && states.ogs.search) {
      Object.assign(states.ogs, { target: 555, restoring: true, search: null, message: 'Reconnected' });
    }
  });
  assert.deepEqual(result.matches, ['ogs']);
  assert.ok(result.actions.some(([provider, action]) => provider === 'pandanet' && action === 'cancelAutomatch'));
});
