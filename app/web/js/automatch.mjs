import { api } from './engine.mjs';

export const serverNames = { pandanet: 'Pandanet', ogs: 'Online Go Server', playok: 'PlayOK', kgs: 'KGS Go Server' };
const servers = Object.keys(serverNames);
const activeGame = state => Boolean(state.game?.ownColor && ['loading', 'playing', 'scoring'].includes(state.game.phase));

function pause(ms, signal) {
  if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal.addEventListener('abort', finish, { once: true });
  });
}

export async function runAutomatch({ signal, onStatus, onMatch, onLateMatch, call = api,
  pandanetOnly = false, pandanetOptions, interval = 300, timeout = 180000, settleDelay = 1200 }) {
  const stop = new AbortController();
  const search = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(timeout)]);
  const notes = new Map();
  const pending = new Map();
  const unconfirmed = new Set();
  const matches = new Set();
  let winner;

  function status(provider, detail) {
    notes.set(provider, detail);
    if (!winner && !signal.aborted) {
      onStatus(servers.filter(server => notes.has(server)).map(server => serverNames[server] + ' · ' + notes.get(server)).join('   |   '));
    }
  }

  function found(provider) {
    pending.delete(provider);
    if (matches.has(provider)) return;
    matches.add(provider);
    if (winner || signal.aborted) {
      onLateMatch(provider);
      return;
    }
    winner = provider;
    stop.abort();
    onMatch(provider);
  }

  const read = (provider, signal) => call(provider, { signal });
  const send = (provider, action, body, keepalive) => call(provider, { method: 'POST', body: { action, ...body }, keepalive });
  function pagehide() {
    stop.abort();
    for (const [provider, [action, body]] of pending) {
      void send(provider, action, body, true).catch(() => {});
    }
  }
  const states = await Promise.allSettled(servers.map(provider => read(provider, search)));
  if (search.aborted) {
    onStatus(signal.aborted ? 'Automatch canceled.' : 'No game found before the search timed out.');
    return;
  }
  for (const [index, result] of states.entries()) {
    if (result.status !== 'fulfilled') continue;
    const provider = servers[index];
    const state = result.value;
    if (!pandanetOnly && provider === 'playok' && (state.status === 'connecting' || (state.status === 'online' && state.busy && state.target != null))) {
      onStatus('Wait for PlayOK to finish its current action.');
      return;
    }
    if (!pandanetOnly && provider === 'playok' && state.status === 'disconnected') continue;
    if (provider === 'ogs' && state.restoring) {
      onStatus('Wait for OGS to restore the current board before searching.');
      return;
    }
    if (activeGame(state) || (provider === 'pandanet' && state.search?.phase === 'found')) {
      onStatus('A game is already in progress on ' + serverNames[provider] + '.');
      return;
    }
    if (state.search || state.outgoing) {
      onStatus('Finish or cancel the current request on ' + serverNames[provider] + ' first.');
      return;
    }
  }

  const playokIndex = servers.indexOf('playok');
  const playokResult = states[playokIndex];
  let recoveredPlayok = false;
  if (!pandanetOnly && playokResult.status === 'fulfilled' && playokResult.value.status === 'disconnected') {
    status('playok', 'reconnecting');
    try {
      const state = await send('playok', 'reconnect');
      states[playokIndex] = { status: 'fulfilled', value: state };
      recoveredPlayok = state.status === 'online';
      if (recoveredPlayok && activeGame(state)) {
        found('playok');
        return;
      }
    } catch {
      status('playok', 'reconnect on the PlayOK tab');
    }
    if (!recoveredPlayok && activeGame(playokResult.value)) {
      onStatus('Your PlayOK game may still be active. Reconnect or sign out on the PlayOK tab before searching.');
      return;
    }
    if (search.aborted) {
      onStatus(signal.aborted ? 'Automatch canceled.' : 'No game found before the search timed out.');
      return;
    }
  }

  async function closeQueue(provider, matched, state) {
    const check = () => read(provider, AbortSignal.timeout(3000)).catch(() => null);
    state ??= await check();
    for (let attempt = 0; attempt < 3; attempt++) {
      if (state && matched(state)) return found(provider);
      if (state?.status === 'online' && ['searching', 'canceling'].includes(state.search?.phase)) {
        state = await send(provider, 'cancelAutomatch', pending.get(provider)?.[1]).catch(() => null);
        if (state && matched(state)) return found(provider);
      }
      await pause(Math.max(interval, settleDelay));
      state = await check();
      if (state && matched(state)) return found(provider);
      if (state?.status === 'online' && !state.search) return;
    }
    unconfirmed.add(provider);
  }

  async function queue(provider, initial) {
    if (initial.status !== 'online' || (provider === 'pandanet' ? initial.guest : !initial.user)) {
      status(provider, 'sign in to search');
      return;
    }
    if (provider === 'kgs' && !initial.user.rank && !initial.estimate) {
      status(provider, 'set your rank estimate on the KGS tab');
      return;
    }
    const isPandanet = provider === 'pandanet';
    const existingGameId = initial.target;
    const cancelOptions = isPandanet ? { requestId: crypto.randomUUID() } : undefined;
    const matched = state => isPandanet
      ? state.search?.phase === 'found' || activeGame(state)
      : state.target !== existingGameId && (activeGame(state) || (provider === 'ogs' && (state.restoring || state.message === 'OGS found an opponent.')));
    let attempted = false;
    let state;
    try {
      let options = { size: 19, speed: 'live', rankDiff: 4 };
      if (isPandanet) {
        const state = initial.matchPresets.length ? initial : await send(provider, 'matchPresets');
        options = { ...(pandanetOptions ?? { preset: state.matchPresets[0].id, weaker: 4, stronger: 4, rated: false }),
          ...cancelOptions };
      }
      if (search.aborted) return;
      pending.set(provider, ['cancelAutomatch', cancelOptions]);
      attempted = true;
      try { state = await send(provider, 'automatch', provider === 'kgs' ? {} : options); }
      catch (error) {
        // Rejections leave existing requests alone. A lost response may have queued this one.
        if (error.status >= 400 && error.status < 500) attempted = false;
        throw error;
      }
      status(provider, isPandanet && state.search?.phase === 'searching' ? 'search confirmed' : 'searching');
      do {
        if (matched(state)) {
          found(provider);
          return;
        }
        if (search.aborted) break;
        if (state.status !== 'online' || !state.search) {
          status(provider, (isPandanet && state.message) || (state.status === 'online' ? 'search ended' : 'disconnected'));
          break;
        }
        await pause(interval, search);
        if (!search.aborted) state = await read(provider, search);
      } while (true);
    } finally {
      try { if (attempted && winner !== provider) await closeQueue(provider, matched, state); }
      finally { pending.delete(provider); }
    }
  }

  async function playok(initial) {
    let state = initial;
    if (!search.aborted && state.status === 'offline') {
      status('playok', 'connecting as guest');
      state = await send('playok', 'login', { guest: true });
    }
    if (state.status !== 'online') {
      status('playok', state.status === 'disconnected' ? 'reconnect on the PlayOK tab' : 'connect as guest to search');
      return;
    }
    if (!search.aborted && state.target != null && (recoveredPlayok || state.game?.phase === 'finished')) {
      state = await send('playok', 'leave', { id: state.target });
    }
    if (state.target != null) {
      status('playok', 'leave your current table to search');
      return;
    }
    status('playok', 'looking for an unrated table');
    const tried = new Set();

    async function waitFor(id, accept, seconds = 4) {
      const end = Date.now() + seconds * 1000;
      do {
        state = await read('playok', search);
        if (state.status !== 'online' || state.game?.id !== id || search.aborted || accept(state)) return state;
        await pause(interval, search);
      } while (!search.aborted && Date.now() < end);
      return state;
    }

    function ownStarted(id, current) {
      return current.status === 'online' && current.game?.id === id && activeGame(current);
    }

    const tableKey = ({ id, black, white }) => JSON.stringify([id, black, white]);
    while (!search.aborted && state.status === 'online' && state.target == null) {
      const table = state.tables.find(entry => !entry.running && entry.blackSeat !== entry.whiteSeat &&
        /,\s*x(?:\s*,|\s*$)/i.test(entry.settings) && !tried.has(tableKey(entry)));
      if (!table) {
        await pause(interval, search);
        if (!search.aborted) state = await read('playok', search);
        continue;
      }

      const { id } = table;
      tried.add(tableKey(table));
      try {
        if (table.black === state.user?.name || table.white === state.user?.name) continue;
        pending.set('playok', ['leave', { id }]);
        state = await send('playok', 'open', { id });
        await waitFor(id, current => current.game.rated != null);
        const fresh = state.tables.find(entry => entry.id === id);
        if (search.aborted || state.game?.id !== id || state.game.rated !== false || !fresh ||
            fresh.running || fresh.blackSeat === fresh.whiteSeat) continue;
        await send('playok', 'sit', { id, seat: fresh.blackSeat ? 1 : 0 });
        await waitFor(id, current => current.game.ownColor &&
          current.tables.some(entry => entry.id === id && entry.blackSeat && entry.whiteSeat));
        if (ownStarted(id, state)) {
          found('playok');
          return;
        }
        const seats = state.tables.find(entry => entry.id === id);
        if (!search.aborted && state.game?.id === id && state.game.ownColor &&
            state.game.rated === false && seats?.blackSeat && seats?.whiteSeat) {
          status('playok', 'waiting for the opponent to start');
          await send('playok', 'ready', { id });
          await waitFor(id, current => ownStarted(id, current), 12);
          if (ownStarted(id, state)) {
            found('playok');
            return;
          }
        }
      } catch (error) {
        if (state.status !== 'online') throw error;
      } finally {
        try {
          if (winner !== 'playok') {
            state = await read('playok');
            for (let attempt = 0; attempt < 3 && state.status === 'online' && state.target === id && !ownStarted(id, state); attempt++) {
              try { state = await send('playok', 'leave', { id }); }
              catch {
                await pause(interval);
                state = await read('playok');
              }
            }
            if (ownStarted(id, state)) found('playok');
            else if (state.target === id) unconfirmed.add('playok');
          }
        } catch (error) {
          unconfirmed.add('playok');
          throw error;
        } finally { pending.delete('playok'); }
        if (unconfirmed.has('playok')) {
          status('playok', 'could not confirm leaving the table');
        } else if (!search.aborted) status('playok', 'looking for an unrated table');
      }
    }
  }

  globalThis.window?.addEventListener('pagehide', pagehide);
  try {
    await Promise.all(states.map(async (result, index) => {
      const provider = servers[index];
      if (pandanetOnly && provider !== 'pandanet') return;
      if (result.status !== 'fulfilled') return status(provider, 'unavailable');
      try {
        if (provider === 'playok') await playok(result.value);
        else await queue(provider, result.value);
      } catch (error) {
        status(provider, error.message);
      }
    }));
  } finally {
    globalThis.window?.removeEventListener('pagehide', pagehide);
  }

  if (unconfirmed.size) {
    const names = servers.filter(provider => unconfirmed.has(provider)).map(provider => serverNames[provider]);
    onStatus((winner ? serverNames[winner] + ' found a game. ' : '') + 'Could not confirm cancellation on ' + names.join(', ') + '.');
  } else if (winner && pandanetOnly) {
    onStatus('Pandanet found an opponent.');
  } else if (winner) {
    onStatus(serverNames[winner] + ' found a game. Other searches closed.' +
      (matches.size > 1 ? ' A game also started during cancellation.' : ''));
  }
  else if (!winner && signal.aborted) onStatus('Automatch canceled.');
  else if (!winner && search.aborted) onStatus('No game found before the search timed out.');
}
