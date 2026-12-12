'use strict';

const { createHash, randomBytes, randomUUID } = require('node:crypto');
const { OnlineError, ServiceHttp, integer, openSocket } = require('./online-transport');
const { addMove, clockData, coordinate, decodePoints, fromGameData, outcome, phaseName, player, summary } = require('./ogs-game');

const onlinePhases = ['playing', 'scoring', 'waiting'];

class OgsSession {
  constructor({ request, makeSocket, clientId = process.env.OPENGO_OGS_CLIENT_ID, beta = false } = {}) {
    this.request = request;
    this.makeSocket = makeSocket;
    this.host = beta ? 'beta.online-go.com' : 'online-go.com';
    this.site = 'https://' + this.host;
    this.clientId = beta ? '' : clientId?.trim();
    this.status = 'offline';
    this.message = '';
    this.games = [];
    this.mine = [];
    this.invites = [];
    this.bots = [];
    this.history = [];
    this.stats = null;
    this.pending = new Map();
    this.requestId = 0;
    this.target = null;
    this.restoring = false;
    this.game = null;
    this.chat = [];
    this.search = null;
  }

  snapshot() {
    return { provider: 'ogs', status: this.status, message: this.message, user: this.user,
      games: this.games, mine: this.mine, invites: this.invites, bots: this.bots,
      target: this.target, game: this.game, restoring: this.restoring, search: this.search, busy: this.busy, chat: this.chat,
      outgoing: this.outgoing, history: this.history, stats: this.stats, oauthAvailable: !!this.clientId };
  }

  async rest(path, options = {}) {
    const headers = { Accept: 'application/json', ...options.headers };
    if (this.oauthAccess) headers.Authorization = 'Bearer ' + this.oauthAccess;
    if (options.method && options.method !== 'GET') {
      headers.Origin = this.site;
      headers.Referer = this.site + '/';
      const csrf = this.http.cookies.get('csrftoken') ?? this.csrf;
      if (csrf) headers['X-CSRFToken'] = csrf;
    }
    const response = await this.http.request(path, { ...options, headers });
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      const status = [400, 401, 403, 404, 429].includes(response.status) ? response.status : 502;
      const reason = data?.detail ?? data?.error;
      const detail = typeof reason === 'string' ? reason.slice(0, 250) : null;
      throw new OnlineError(detail || `OGS returned HTTP ${response.status}.`, status);
    }
    return data;
  }

  async signIn(body) {
    this.oauthPending = null;
    this.http = new ServiceHttp(this.site, this.request);
    this.status = 'connecting';
    this.message = 'Connecting to OGS…';
    this.game = null;
    this.target = null;
    this.restoring = false;
    this.chat = [];
    this.search = null;
    try {
      const config = await this.rest('/api/v1/ui/config');
      this.csrf = config?.csrf_token;
      this.jwt = '';
      this.user = null;
      if (body.guest !== true) {
        const username = typeof body.username === 'string' ? body.username.trim() : '';
        const password = body.password;
        if (!username || username.length > 150 || /[\x00-\x1f]/.test(username) ||
            typeof password !== 'string' || !password || password.length > 300) {
          throw new OnlineError('Enter your OGS username or email and password.', 400);
        }
        const login = await this.rest('/api/v0/login', { method: 'POST', json: {
          username, password, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        } });
        if (typeof login?.user_jwt !== 'string' || !login?.user?.id) {
          throw new OnlineError('OGS requires an additional sign-in step. Use the official OGS site for this account.', 401);
        }
        this.jwt = login.user_jwt;
        this.user = player(login.user);
      }
      await this.connect();
      await this.loadLobby();
    } catch (error) {
      this.disconnect();
      this.message = error.message;
      throw error;
    }
  }

  async loadLobby() {
    await this.listGames('live');
    if (this.user) {
      void this.listMine().catch(() => {});
      void this.listHistory().catch(() => {});
    }
  }

  beginOAuth(origin) {
    if (!this.clientId) throw new OnlineError('OGS browser sign-in needs an OpenGo application ID.', 503);
    const state = randomBytes(24).toString('base64url');
    const verifier = randomBytes(32).toString('base64url');
    const redirect = new URL('/?server=ogs', origin).href;
    this.oauthPending = { state, verifier, redirect, expires: Date.now() + 300000 };
    const params = new URLSearchParams({
      client_id: this.clientId, redirect_uri: redirect, response_type: 'code', scope: 'read write',
      state, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    });
    return { authorizationUrl: this.site + '/oauth2/authorize/?' + params.toString() };
  }

  async completeOAuth(body) {
    const pending = this.oauthPending;
    if (!pending || pending.expires < Date.now() || body.state !== pending.state) {
      throw new OnlineError('That OGS sign-in has expired. Start a new sign-in from OpenGo.', 400);
    }
    this.oauthPending = null;
    if (body.denied) throw new OnlineError('OGS sign-in was canceled.', 403);
    if (typeof body.code !== 'string' || body.code.length > 400 || !body.code) throw new OnlineError('OGS did not return a sign-in code.', 400);
    this.http = new ServiceHttp(this.site, this.request);
    try {
      const token = await this.rest('/oauth2/token/', { method: 'POST', form: {
        client_id: this.clientId, grant_type: 'authorization_code', code: body.code,
        redirect_uri: pending.redirect, code_verifier: pending.verifier,
      } });
      if (typeof token?.access_token !== 'string' || !token.access_token) {
        throw new OnlineError('OGS did not confirm the authorization.', 401);
      }
      this.oauthAccess = token.access_token;
      this.oauthRefresh = token.refresh_token;
      const config = await this.rest('/api/v1/ui/config');
      if (!config?.user_jwt || !config?.user?.id || config.user.anonymous) {
        throw new OnlineError('OGS did not return an authenticated account.', 401);
      }
      this.jwt = config.user_jwt;
      this.user = player(config.user);
      this.csrf = config.csrf_token;
      await this.connect();
      await this.loadLobby();
    } catch (error) {
      this.disconnect();
      throw error;
    }
  }

  async revokeOAuth() {
    if (!this.oauthAccess) return;
    await this.rest('/oauth2/revoke_token/', { method: 'POST',
      form: { client_id: this.clientId, token: this.oauthRefresh || this.oauthAccess } }).catch(() => {});
  }

  async connect() {
    const socket = await openSocket('wss://' + this.host + '/ws', this.makeSocket);
    this.socket = socket;
    socket.addEventListener('message', event => {
      if (socket !== this.socket || typeof event.data !== 'string' || event.data.length > 2e6) return;
      try { this.receive(JSON.parse(event.data)); }
      catch (error) { this.message = error instanceof OnlineError ? error.message : 'OGS sent an unreadable update.'; }
    });
    socket.addEventListener('close', () => {
      if (socket === this.socket) {
        this.closeSocket();
        this.status = 'disconnected';
        this.message = 'Lost the OGS connection. Reconnect before playing.';
      }
    });
    await this.send('authenticate', { jwt: this.jwt, client: 'OpenGo', client_version: '0.1', language: 'en' }, true);
    this.status = 'online';
    this.message = this.user ? 'Signed in to OGS.' : 'Watching OGS as a guest.';
    this.ping = setInterval(() => {
      if (socket.readyState === 1) this.send('net/ping', { client: Date.now() });
    }, 15000);
    this.ping.unref();
    if (this.target) this.openGame(this.target);
    if (this.user) {
      this.send('automatch/list', {});
      if (this.outgoing) this.keepChallengeAlive();
    }
  }

  closeSocket() {
    clearInterval(this.ping);
    clearInterval(this.challengeTimer);
    const socket = this.socket;
    this.socket = null;
    for (const { timer, reject } of this.pending.values()) {
      clearTimeout(timer);
      reject(new OnlineError('The OGS connection closed.', 503));
    }
    this.pending.clear();
    socket?.close();
  }

  disconnect() {
    this.closeSocket();
    this.status = 'offline';
    this.message = 'Signed out of OGS.';
    this.http = null;
    this.jwt = '';
    this.csrf = '';
    this.oauthAccess = '';
    this.oauthRefresh = '';
    this.oauthPending = null;
    this.user = null;
    this.search = null;
    this.games = [];
    this.mine = [];
    this.invites = [];
    this.bots = [];
    this.history = [];
    this.stats = null;
    this.game = null;
    this.target = null;
    this.restoring = false;
    this.chat = [];
    this.outgoing = null;
  }

  send(command, data, response = false) {
    if (this.socket?.readyState !== 1) throw new OnlineError('Connect to OGS first.');
    const frame = [command, data];
    if (!response) {
      this.socket.send(JSON.stringify(frame));
      return;
    }
    const id = ++this.requestId;
    frame.push(id);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new OnlineError('OGS did not confirm the request. Sync before retrying.', 504));
      }, 8500);
      this.pending.set(id, { timer, resolve, reject });
      this.socket.send(JSON.stringify(frame));
    });
  }

  receive(frame) {
    if (!Array.isArray(frame)) return;
    const [type, data, error] = frame;
    if (typeof type === 'number') {
      const pending = this.pending.get(type);
      if (!pending) return;
      this.pending.delete(type);
      clearTimeout(pending.timer);
      if (error) pending.reject(new OnlineError(String(error.message ?? error.error ?? 'OGS rejected that request.').slice(0, 250)));
      else pending.resolve(data);
      return;
    }
    if (type === 'active-bots' && data) {
      this.bots = Object.values(data).filter(item => !item.config?.hidden).map(player).filter(item => item.id > 0);
      return;
    }
    if (type === 'automatch/entry' && data?.uuid) {
      if (this.search?.uuid === data.uuid && this.search.phase === 'canceling') return;
      this.search = { uuid: data.uuid, phase: 'searching' };
      return;
    }
    if (type === 'automatch/cancel' && (!data?.uuid || data.uuid === this.search?.uuid)) {
      this.search = null;
      return;
    }
    if (type === 'automatch/start' && Number.isSafeInteger(data?.game_id)) {
      this.search = null;
      this.openGame(data.game_id, true);
      this.message = 'OGS found an opponent.';
      return;
    }
    if (type === 'notification' && data?.type === 'gameOfferRejected' && data.game_id === this.outgoing?.game_id) {
      this.clearChallenge();
      this.message = 'The opponent declined your OGS challenge.';
      return;
    }
    if (type === 'active_game' && this.user) {
      const item = summary(data);
      if (item && [item.black.id, item.white.id].includes(this.user.id)) {
        this.mine = item.phase === 'finished' ? this.mine.filter(game => game.id !== item.id) :
          [item, ...this.mine.filter(game => game.id !== item.id)].slice(0, 50);
        if (this.target == null && item.phase === 'playing') this.openGame(item.id, true);
      }
      return;
    }
    if (typeof type !== 'string' || !type.startsWith(`game/${this.target}/`)) return;
    this.updateGame(type.slice(type.indexOf('/', 5) + 1), data);
  }

  updateGame(event, data) {
    const game = this.game;
    if (event === 'gamedata') {
      this.game = fromGameData({ ...data, game_id: this.target }, this.user, (game?.revision ?? 0) + 1);
      this.restoring = false;
      if (this.outgoing?.game_id === this.target && this.game.phase !== 'waiting') {
        this.clearChallenge();
        this.message = 'OGS challenge accepted.';
      }
      if (this.game.phase === 'finished') void this.finishGame(this.game);
      return;
    }
    if (event === 'error') {
      this.message = typeof data === 'string' ? data.slice(0, 250) : 'OGS could not open that game.';
      return;
    }
    // Incremental events cannot certify a board after a missed move or a reconnect.
    if (this.restoring || !game || game.id !== this.target) return;
    if (event === 'move') {
      if (!Array.isArray(data?.move) || data.move_number <= game.moves.length) return;
      if (data.move_number !== game.moves.length + 1) { this.sync(); return; }
      addMove(game, data.move);
      game.movePending = false;
      game.undo = null;
      game.accepted = [];
      game.revision++;
    } else if (event === 'clock') {
      game.clocks = clockData(data, game);
    } else if (event === 'phase') {
      game.phase = phaseName(data);
      game.revision++;
      if (game.phase === 'finished') void this.finishGame(game);
    } else if (event === 'removed_stones' && typeof data?.all_removed === 'string') {
      game.dead = decodePoints(data.all_removed, game.width, game.height);
      game.accepted = [];
      game.revision++;
    } else if (event === 'removed_stones_accepted') {
      const color = data.player_id === game.black.id ? 'B' : 'W';
      if (!game.accepted.includes(color)) game.accepted.push(color);
      if (data.phase === 'finished') {
        game.phase = 'finished';
        game.result = outcome(data, game);
        game.revision++;
      }
    } else if (event === 'chat') {
      const line = data?.line;
      if (typeof line?.body === 'string' && !this.chat.some(entry => entry.id === line.chat_id)) {
        this.chat = [...this.chat, { id: line.chat_id, sender: String(line.username || ''),
          body: line.body.slice(0, 1000) }].slice(-75);
      }
    } else if (event === 'reset-chats') {
      this.chat = [];
    } else if (event === 'undo_requested') {
      const moveNumber = Number(data?.move_number ?? data);
      if (Number.isSafeInteger(moveNumber)) game.undo = { moveNumber, sender: data?.requested_by ?? null };
    } else if (event === 'undo_canceled') {
      game.undo = null;
    } else if (event === 'undo_accepted') {
      game.undo = null;
      this.sync();
    }
  }

  async finishGame(game) {
    try {
      const info = await this.rest('/api/v1/games/' + game.id);
      if (game === this.game) {
        game.result = outcome(info, game) || game.result;
        game.revision++;
      }
    } catch { /* The completed game remains available for review. */ }
  }

  openGame(id, own = false) {
    if (this.target && this.target !== id) this.send('game/disconnect', { game_id: this.target });
    if (this.target !== id) {
      this.restoring = false;
      this.game = null;
      this.chat = [];
    }
    this.target = id;
    this.restoring ||= own || Boolean(this.game?.ownColor && this.game.phase !== 'finished') ||
      this.mine.some(item => item.id === id && item.phase !== 'finished');
    this.send('game/connect', { game_id: id, chat: true });
  }

  sync() {
    if (!this.target) return;
    const id = this.target;
    this.send('game/disconnect', { game_id: id });
    this.openGame(id);
  }

  async listGames(list) {
    const data = await this.send('gamelist/query', { list, sort_by: 'rank', where: { hide_other: false }, from: 0, limit: 60 }, true);
    this.games = (data?.results ?? []).map(summary).filter(Boolean);
  }

  async listMine() {
    const user = this.user;
    const data = await this.rest(`/api/v1/players/${user.id}/games/?page_size=20&source=play&ended__isnull=true`);
    if (user === this.user) this.mine = (data?.results ?? []).map(summary).filter(Boolean);
  }

  async listHistory() {
    const user = this.user;
    const data = await this.rest(`/api/v1/players/${user.id}/games/?page_size=50&source=play&ended__isnull=false&ordering=-ended`);
    if (user !== this.user) return;
    const games = (data?.results ?? []).filter(entry => entry.ended && !entry.annulled);
    const stats = { wins: 0, losses: 0, draws: 0, sample: games.length };
    this.history = games.flatMap(entry => {
      const game = summary(entry);
      if (!game) return [];
      const color = game.black.id === user.id ? 'B' : game.white.id === user.id ? 'W' : null;
      const result = outcome(entry, game);
      if (color && result[1] === '+') stats[result.startsWith(color) ? 'wins' : 'losses']++;
      if (color && result === '0') stats.draws++;
      return [{ ...game, result }];
    });
    this.stats = stats;
  }

  requireAccount() {
    if (!this.user) throw new OnlineError('Sign in to OGS to play.', 401);
  }

  async action(body, origin) {
    if (this.busy) throw new OnlineError('Wait for the current OGS request.');
    const action = body?.action;
    this.busy = action;
    try {
      if (action === 'logout') {
        if (this.outgoing && this.status === 'online') await this.cancelChallenge();
        if (this.search && this.status === 'online') this.send('automatch/cancel', { uuid: this.search.uuid });
        await this.revokeOAuth();
        this.disconnect();
        return;
      }
      if (['login', 'oauthStart', 'oauthComplete'].includes(action)) {
        if (this.status !== 'offline') throw new OnlineError('Sign out before switching accounts.');
        if (action === 'oauthStart') return this.beginOAuth(origin);
        if (action === 'oauthComplete') return await this.completeOAuth(body);
        return await this.signIn(body);
      }
      if (action === 'reconnect') {
        if (this.status !== 'disconnected' || !this.http) throw new OnlineError('There is no OGS connection to restore.');
        return await this.connect();
      }
      if (this.status !== 'online') throw new OnlineError('Connect to OGS first.');
      return await this.perform(action, body);
    } finally { this.busy = ''; }
  }

  async perform(action, body) {
    if (action === 'list') return this.listGames(body.list === 'corr' ? 'corr' : 'live');
    if (action === 'open') return this.openGame(integer(body.id, 1, 1e10, 'OGS game ID'));
    if (action === 'sync') return this.sync();
    this.requireAccount();
    if (this.restoring && ['automatch', 'accept', 'challenge'].includes(action)) {
      throw new OnlineError('Wait for OGS to restore the current board before starting another game.');
    }
    if (action === 'mine') return this.listMine();
    if (action === 'history') return this.listHistory();
    if (action === 'automatch') {
      if (this.search) throw new OnlineError('An OGS search is already active.');
      const size = integer(body.size, 9, 19, 'board size');
      if (![9, 13, 19].includes(size) || !['blitz', 'rapid', 'live', 'correspondence'].includes(body.speed)) {
        throw new OnlineError('Choose an OGS board size and speed.', 400);
      }
      const uuid = randomUUID();
      const rankDiff = integer(body.rankDiff, 0, 9, 'rank range');
      this.search = { uuid, phase: 'searching' };
      this.send('automatch/find_match', {
        uuid, size_speed_options: [{ size: size + 'x' + size, speed: body.speed, system: 'byoyomi' }],
        lower_rank_diff: rankDiff, upper_rank_diff: rankDiff,
        rules: { condition: 'preferred', value: 'japanese' },
        handicap: { condition: 'preferred', value: 'enabled' },
      });
      return;
    }
    if (action === 'cancelAutomatch') {
      if (!this.search) throw new OnlineError('There is no OGS search to cancel.');
      this.send('automatch/cancel', { uuid: this.search.uuid });
      if (this.search) this.search = { ...this.search, phase: 'canceling' };
      return;
    }
    if (action === 'invites') {
      const data = await this.rest('/api/v1/me/challenges?page_size=30');
      this.invites = (data?.results ?? []).filter(item => item.challenger?.id > 0 && item.challenger.id !== this.user.id)
        .map(item => ({ id: item.id, name: item.challenger.username, size: item.game?.width, ranked: item.game?.ranked,
          gameId: item.game?.id ?? item.game_id }));
      return;
    }
    if (['accept', 'decline'].includes(action)) {
      const invite = this.invites.find(item => item.id === body.id);
      if (!invite) throw new OnlineError('Refresh OGS invitations first.');
      const res = action === 'accept' ? await this.rest(`/api/v1/me/challenges/${invite.id}/accept`, { method: 'POST', json: {} }) :
        await this.rest(`/api/v1/me/challenges/${invite.id}`, { method: 'DELETE' });
      this.invites = this.invites.filter(item => item !== invite);
      const id = res?.game_id ?? res?.game?.id ?? invite.gameId;
      if (action === 'accept' && Number.isSafeInteger(id)) this.openGame(id, true);
      return;
    }
    if (action === 'challenge') return this.challenge(body);
    if (action === 'cancelChallenge') return this.cancelChallenge();
    return this.gameAction(action, body);
  }

  async challenge(body) {
    if (this.outgoing || this.search) throw new OnlineError('Cancel your current OGS search or challenge first.');
    const opponent = integer(body.opponent, 1, 1e10, 'OGS player ID');
    const size = integer(body.size, 9, 19, 'board size');
    if (![9, 13, 19].includes(size) || opponent === this.user.id) throw new OnlineError('Choose an opponent and board size.', 400);
    const data = await this.rest(`/api/v1/players/${opponent}/challenge`, { method: 'POST', json: {
      initialized: false, challenger_color: 'automatic', min_ranking: -1000, max_ranking: 1000, invite_only: false,
      game: { name: 'OpenGo', rules: 'japanese', width: size, height: size, ranked: false,
        handicap: 0, komi_auto: 'automatic', private: false, disable_analysis: true, rengo: false,
        time_control: 'byoyomi', time_control_parameters: { system: 'byoyomi', time_control: 'byoyomi', speed: 'rapid',
          main_time: 300, period_time: 30, periods: 5 }, pause_on_weekends: false,
      },
    } });
    const id = data?.game?.id ?? data?.game ?? data?.game_id;
    const challengeId = data?.challenge?.id ?? data?.challenge;
    if (Number.isSafeInteger(challengeId) && Number.isSafeInteger(id)) {
      this.outgoing = { challenge_id: challengeId, game_id: id, created: Date.now() };
      this.keepChallengeAlive();
    }
    if (Number.isSafeInteger(id)) this.openGame(id);
    this.message = 'Unrated OGS challenge sent.';
  }

  keepChallengeAlive() {
    clearInterval(this.challengeTimer);
    this.challengeTimer = setInterval(() => {
      const outgoing = this.outgoing;
      if (!outgoing || this.socket?.readyState !== 1) return;
      if (Date.now() - outgoing.created >= 180000) {
        void this.cancelChallenge().then(() => { this.message = 'The OGS challenge expired after three minutes.'; })
          .catch(() => this.clearChallenge());
      } else {
        const { challenge_id, game_id } = outgoing;
        this.send('challenge/keepalive', { challenge_id, game_id });
      }
    }, 1000);
    this.challengeTimer.unref();
  }

  clearChallenge() {
    this.outgoing = null;
    clearInterval(this.challengeTimer);
  }

  async cancelChallenge() {
    if (!this.outgoing) throw new OnlineError('There is no active OGS challenge.');
    const { challenge_id } = this.outgoing;
    clearInterval(this.challengeTimer);
    try { await this.rest('/api/v1/me/challenges/' + challenge_id, { method: 'DELETE' }); }
    catch (error) { if (error.status !== 404) throw error; }
    this.clearChallenge();
    this.message = 'OGS challenge canceled.';
  }

  async gameAction(action, body) {
    if (this.restoring) throw new OnlineError('Wait for OGS to restore the current board. Try Sync board if needed.');
    const game = this.game;
    if (action === 'chat' && game?.id === body.id) {
      const text = typeof body.message === 'string' ? body.message.trim() : '';
      if (!text || text.length > 400) throw new OnlineError('Enter a chat message under 400 characters.', 400);
      return this.send('game/chat', { game_id: game.id, type: 'main', move_number: game.moves.length, body: text }, true);
    }
    if (!game?.ownColor || body.id !== game.id || body.revision !== game.revision || !onlinePhases.includes(game.phase)) {
      throw new OnlineError('The OGS position changed. Check the board and try again.');
    }
    const game_id = game.id;
    let command;
    let data = { game_id };
    const moving = action === 'move' || action === 'pass';
    if (moving) {
      if (game.phase !== 'playing' || game.turn !== game.ownColor) throw new OnlineError('Wait for your turn.');
      if (game.movePending) throw new OnlineError('Waiting for OGS to confirm your move.');
      const point = action === 'pass' ? null : integer(body.point, 0, game.width * game.height - 1, 'intersection');
      command = 'game/move';
      data.move = coordinate(point, game.width);
    } else if (action === 'resign' || action === 'cancel') {
      command = 'game/' + action;
    } else if (action === 'undo') {
      command = 'game/undo/request';
      data.move_number = game.moves.length;
    } else if (action === 'acceptUndo' || action === 'cancelUndo') {
      if (!game.undo) throw new OnlineError('There is no pending OGS undo request.');
      command = action === 'acceptUndo' ? 'game/undo/accept' : 'game/undo/cancel';
      data.move_number = game.undo.moveNumber;
    } else if (action === 'mark' || action === 'done' || action === 'resumePlay') {
      if (game.phase !== 'scoring') throw new OnlineError('OGS has not started score confirmation.');
      if (action === 'mark') {
        if (!Array.isArray(body.stones) || !body.stones.length || body.stones.length > game.width * game.height) {
          throw new OnlineError('Select a group or empty intersection.', 400);
        }
        const points = [...new Set(body.stones)].map(point => integer(point, 0, game.width * game.height - 1, 'intersection'));
        command = 'game/removed_stones/set';
        data = { game_id, removed: !points.every(point => game.dead.includes(point)),
          stones: points.map(point => coordinate(point, game.width)).join('') };
      } else if (action === 'done') {
        command = 'game/removed_stones/accept';
        data = { game_id, strict_seki_mode: false, stones: game.dead.map(point => coordinate(point, game.width)).sort().join('') };
      } else command = 'game/removed_stones/reject';
    } else throw new OnlineError('Unknown OGS action.', 400);
    if (!moving) return this.send(command, data, true);
    game.movePending = true;
    try { await this.send(command, data, true); }
    catch (error) {
      game.movePending = false;
      throw error;
    }
    setTimeout(() => {
      if (this.socket?.readyState === 1 && this.game === game && game.movePending) this.sync();
    }, 3000).unref();
  }
}

module.exports = { OgsSession };
