'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { OnlineError, ServiceHttp, integer } = require('./online-transport');
const { KgsGame, liveGame, player, sameName } = require('./kgs-game');

const origin = 'https://www.gokgs.com';
const endpoint = '/json-cors/access';
const rankedEstimate = /^(?:[1-9]|[12]\d|30)k$/;
const active = game => Boolean(game?.ownColor && ['playing', 'scoring'].includes(game.phase));
const errors = {
  LOGIN_FAILED_NO_SUCH_USER: 'KGS could not find that account.',
  LOGIN_FAILED_BAD_PASSWORD: 'KGS rejected that password.',
  LOGIN_FAILED_USER_ALREADY_EXISTS: 'That KGS name is already in use.',
  RECONNECT: 'This account signed in elsewhere. Sign in again to reconnect.',
  LOGOUT: 'KGS disconnected. Sign in again to reconnect.',
};

class KgsSession {
  constructor(request) {
    this.request = request;
    this.status = 'offline';
    this.message = '';
    this.games = new Map();
  }

  snapshot() {
    const game = this.game?.snapshot(this.user?.name, this.games.get(this.target));
    return { status: this.status, message: this.message, user: this.user, target: this.target,
      busy: this.busy, search: this.search, game, estimate: this.estimate,
      games: [...this.games.values()].sort((a, b) => b.observers - a.observers).slice(0, 120) };
  }

  disconnect(message = 'Signed out of KGS.') {
    this.connection?.abort.abort();
    clearTimeout(this.settling);
    clearTimeout(this.moveTimer);
    this.connection = null;
    this.status = 'offline';
    this.message = message;
    this.user = null;
    this.games.clear();
    this.game = null;
    this.target = null;
    this.search = null;
    this.estimate = '';
  }

  async close() {
    const connection = this.connection;
    if (!connection) return;
    try { await this.post(connection, { type: 'LOGOUT' }, 2500); }
    catch { /* The HTTP session expires if KGS is already unavailable. */ }
    finally { this.disconnect(); }
  }

  async post(connection, json, timeout = 10000) {
    const response = await connection.http.request(endpoint, {
      method: 'POST', json, timeout, signal: connection.abort.signal,
    });
    if (!response.ok) throw new OnlineError('KGS rejected the request (HTTP ' + response.status + ').', 502);
    await response.text();
  }

  async read(connection, timeout, signal = connection.abort.signal) {
    const response = await connection.http.request(endpoint, {
      headers: { Accept: 'application/json' }, timeout, signal,
    });
    if (!response.ok) throw new OnlineError('KGS closed the connection (HTTP ' + response.status + ').', 502);
    const data = await response.json().catch(() => null);
    if (!data || (data.messages != null && !Array.isArray(data.messages))) {
      throw new OnlineError('KGS returned an unreadable update.', 502);
    }
    return data.messages ?? [];
  }

  async login(body) {
    if (this.connection) throw new OnlineError('Sign out of KGS before switching accounts.');
    const name = typeof body.username === 'string' ? body.username.trim() : '';
    if (!/^[a-z0-9]{1,10}$/i.test(name) || typeof body.password !== 'string' || !body.password || body.password.length > 256) {
      throw new OnlineError('Enter your KGS username and password.', 400);
    }
    const connection = { http: new ServiceHttp(origin, this.request), abort: new AbortController() };
    this.connection = connection;
    this.status = 'connecting';
    this.message = 'Connecting to KGS…';
    try {
      await this.post(connection, { type: 'LOGIN', name, password: body.password, locale: 'en_US' });
      const signal = AbortSignal.any([connection.abort.signal, AbortSignal.timeout(12000)]);
      while (this.status === 'connecting') {
        for (const message of await this.read(connection, 12000, signal)) {
          if (errors[message.type]) throw new OnlineError(errors[message.type], 401);
          this.receive(connection, message);
        }
      }
      if (!this.user || this.connection !== connection) throw new OnlineError('KGS did not confirm sign-in.', 401);
      void this.listen(connection);
      await this.post(connection, { type: 'GLOBAL_LIST_JOIN_REQUEST', list: 'ACTIVES' });
    } catch (error) {
      if (this.connection === connection) this.disconnect('');
      throw error;
    }
  }

  async listen(connection) {
    while (this.connection === connection) {
      try {
        const frames = await this.read(connection, 70000);
        for (const message of frames) this.receive(connection, message);
        if (!frames.length) await delay(100, undefined, { signal: connection.abort.signal });
      } catch (error) {
        if (this.connection === connection) this.disconnect(error.message);
      }
    }
  }

  receive(connection, message) {
    if (this.connection !== connection) return;
    const { type, channelId } = message;
    if (type === 'LOGIN_SUCCESS' && message.you?.name) {
      this.user = player(message.you);
      this.status = 'online';
      this.message = 'Connected to KGS.';
    } else if (errors[type]) {
      this.disconnect(errors[type]);
    } else if (type === 'AUTOMATCH_PREFS') {
      if (rankedEstimate.test(message.estimatedRank ?? '')) this.estimate = message.estimatedRank;
    } else if (type === 'AUTOMATCH_STATUS') {
      clearTimeout(this.settling);
      if (message.enabled) this.search = { phase: 'searching' };
      else if (this.search) {
        this.search = { phase: 'settling' };
        this.settling = setTimeout(() => { this.search = null; }, 2200);
        this.settling.unref?.();
      }
    } else if (type === 'GLOBAL_GAMES_JOIN' || type === 'GAME_LIST') {
      if (type === 'GLOBAL_GAMES_JOIN') this.games.clear();
      for (const data of message.games ?? []) {
        const game = liveGame(data);
        if (game) this.games.set(game.id, game);
        else this.games.delete(data.channelId);
      }
    } else if (type === 'GAME_CONTAINER_REMOVE_GAME') {
      this.games.delete(message.gameId);
    } else if (type === 'GAME_NOTIFY') {
      const game = liveGame(message.game);
      if (game) this.games.set(game.id, game);
    } else if (type === 'GAME_JOIN') {
      const game = new KgsGame(message);
      const snapshot = game.snapshot(this.user?.name, this.games.get(channelId));
      if (channelId !== this.target && !snapshot.ownColor) return;
      const previous = this.target;
      this.target = channelId;
      this.game = game;
      if (previous && previous !== channelId) {
        void this.post(connection, { type: 'UNJOIN_REQUEST', channelId: previous }).catch(() => {});
      }
      if (active(snapshot)) {
        clearTimeout(this.settling);
        this.search = null;
        this.message = 'Your KGS game is open.';
      }
    } else if (channelId === this.target) {
      if (type === 'UNJOIN' || type === 'CLOSE' || type === 'PRIVATE_KEEP_OUT') {
        this.target = null;
        this.game = null;
        if (type === 'PRIVATE_KEEP_OUT') this.message = 'This KGS game is private.';
      } else if (type === 'GAME_TIME_EXPIRED') {
        void this.post(connection, { type, channelId }).catch(() => {});
      } else if (['GAME_UPDATE', 'GAME_STATE', 'GAME_OVER', 'GAME_UNDO_REQUEST', 'CHAT'].includes(type)) {
        this.game?.update(message);
      }
    }
  }

  async action(body) {
    if (this.busy) throw new OnlineError('Wait for the current KGS request.');
    this.busy = true;
    try { return await this.perform(body); }
    finally { this.busy = false; }
  }

  async perform(body) {
    const { action } = body ?? {};
    if (action === 'login') return this.login(body);
    const connection = this.connection;
    if (this.status !== 'online' || !connection) throw new OnlineError('Sign in to KGS first.');
    const game = this.game?.snapshot(this.user.name, this.games.get(this.target));
    const send = (type, fields) => this.post(connection, { type, ...fields });

    if (action === 'logout') {
      if (active(game)) throw new OnlineError('Finish your KGS game before signing out.');
      return this.close();
    }
    if (action === 'open') {
      if (active(game)) throw new OnlineError('Finish your KGS game before opening another.');
      const channelId = integer(body.id, 1, 2147483647, 'KGS game number');
      if (this.target === channelId) return;
      if (this.target) await send('UNJOIN_REQUEST', { channelId: this.target });
      this.target = channelId;
      this.game = null;
      try { await send('JOIN_REQUEST', { channelId }); }
      catch (error) {
        if (this.target === channelId) this.target = null;
        throw error;
      }
      return;
    }
    if (action === 'automatch') {
      if (active(game) || this.search) throw new OnlineError('Finish your current KGS game or search first.');
      const estimate = body.estimate || this.estimate;
      if (!this.user.rank && !rankedEstimate.test(estimate)) {
        throw new OnlineError('Choose your estimated rank on the KGS tab first.', 400);
      }
      const search = this.search = { phase: 'searching' };
      try {
        await send('AUTOMATCH_CREATE', { maxHandicap: 4,
          ...(rankedEstimate.test(estimate) ? { estimatedRank: estimate } : {}),
          freeOk: true, rankedOk: body.ranked === true, robotOk: false, humanOk: true,
          blitzOk: false, fastOk: true, mediumOk: true, unrankedOk: true });
        if (rankedEstimate.test(estimate)) this.estimate = estimate;
      } catch (error) {
        // A transport failure can occur after KGS has already queued the search.
        if (this.search === search && error.status !== 502) this.search = null;
        throw error;
      }
      return;
    }
    if (action === 'cancelAutomatch') {
      if (!this.search || this.search.phase === 'settling') throw new OnlineError('There is no KGS search to cancel.');
      await send('AUTOMATCH_CANCEL');
      if (this.search?.phase === 'searching') this.search = { phase: 'canceling' };
      return;
    }
    if (!game || game.id !== body.id) throw new OnlineError('Open a KGS game first.');
    const channelId = game.id;
    if (action === 'chat') {
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (!text || text.length > 1000) throw new OnlineError('Enter a KGS message under 1001 characters.', 400);
      return send('CHAT', { channelId, text });
    }
    if (!active(game) || game.adjourned) throw new OnlineError('This KGS game cannot accept that action.');
    if (game.revision !== body.revision || game.pending) throw new OnlineError('The KGS board changed. Try again.');
    if (action === 'resign') return send('GAME_RESIGN', { channelId });
    if (action === 'undo') return send(game.undo ? 'GAME_UNDO_ACCEPT' : 'GAME_UNDO_REQUEST', { channelId });
    if (action === 'done' && game.canScore && Number.isInteger(this.game.state.doneId)) {
      return send('GAME_SCORING_DONE', { channelId, doneId: this.game.state.doneId });
    }
    if (action === 'mark' && game.canScore) {
      const point = integer(body.point, 0, game.width * game.height - 1, 'intersection');
      return send('GAME_MARK_LIFE', { channelId, x: point % game.width, y: Math.floor(point / game.width),
        alive: game.dead.includes(point) });
    }
    if (!['move', 'pass'].includes(action) || !game.canMove) throw new OnlineError('Wait for your turn on KGS.');
    const point = action === 'pass' ? null : integer(body.point, 0, game.width * game.height - 1, 'intersection');
    const loc = point === null ? 'PASS' : { x: point % game.width, y: Math.floor(point / game.width) };
    const current = this.game;
    current.pending = true;
    try { await send('GAME_MOVE', { channelId, loc }); }
    catch (error) { current.pending = false; throw error; }
    clearTimeout(this.moveTimer);
    this.moveTimer = setTimeout(() => { current.pending = false; }, 5000);
    this.moveTimer.unref?.();
  }
}

module.exports = { KgsSession };
