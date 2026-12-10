'use strict';

const { setTimeout: delay } = require('node:timers/promises');
const { OnlineError, integer, ServiceHttp } = require('./online-transport');
const { decodeMoves, playokTable, readPlayokState, wirePoint, PASS } = require('./playok-game');

const site = 'https://www.playok.com';
const lobbyPath = '/en/go/';
const relay = 'https://x.playok.com';
const tableModes = new Set([9, 13, 19]);
const defaultKomi = size => size === 19 ? 7.5 : 5.5;
const safeDisconnect = game => game?.ownColor && ['playing', 'scoring'].includes(game.phase);

class PlayOkConnection {
  constructor(fetcher = globalThis.fetch) {
    this.fetch = fetcher;
    this.http = new ServiceHttp(site, fetcher);
    this.abort = new AbortController();
    this.requests = Promise.resolve();
  }

  async open(username, password, resume) {
    let login = resume?.login ?? '';
    if (username && !resume) {
      this.http.cookies.set('ref', site + lobbyPath);
      const response = await this.http.request('/en/login.phtml', {
        method: 'POST', form: { username, pw: password }, headers: { Referer: site + '/en/' },
      });
      if (response.status >= 500) throw new OnlineError('PlayOK sign-in is temporarily unavailable.', 502);
      login = this.http.cookies.get('ksession')?.split(':')[0] ?? '';
      if (!login) throw new OnlineError('PlayOK did not approve the sign-in. Check your credentials or use PlayOK to complete any account check.', 401);
    } else if (!username) {
      this.http.cookies.set('kguest', '1');
    }
    const cookie = resume?.cookie ?? this.http.cookies.get('ksession');
    if (cookie) this.http.cookies.set('ksession', cookie);
    this.login = login;
    this.cookie = cookie;
    const page = await this.http.request(lobbyPath);
    const html = await page.text();
    const meta = name => new RegExp(`window\\.${name}\\s*=\\s*["']?(\\d+)`).exec(html)?.[1];
    const access = meta('ap');
    const version = meta('ge');
    if (!page.ok || !access || !version) {
      throw new OnlineError('Could not open the PlayOK Go lobby.', 502);
    }
    this.id = (await this.post('/r/0', '1')).trim();
    if (!/^\d{10,30}$/.test(this.id)) throw new OnlineError('PlayOK did not open a game connection.', 502);
    await this.send([1721], [
      login + (resume?.autoId ?? '+') + '|' + access + '|' + version, 'en', '', '', 'OpenGo/1.0',
      '/' + Date.now() + '/3', 'w', '1280x800 1', 'ref:' + site + lobbyPath, 'ver:263',
    ]);
    this.http.cookies.clear();
  }

  async post(path, body, timeout = 12000) {
    let response;
    try {
      response = await this.fetch(relay + path, {
        method: 'POST', body, redirect: 'error',
        signal: AbortSignal.any([AbortSignal.timeout(timeout), this.abort.signal]),
        headers: {
          'Content-Type': 'text/plain;charset=UTF-8',
          Origin: site, Referer: site + lobbyPath,
        },
      });
    } catch {
      throw new OnlineError('The PlayOK game connection timed out.', 502);
    }
    if (!response.ok) throw new OnlineError('PlayOK closed the game connection.', 502);
    return response.text();
  }

  send(i, s) {
    const next = this.requests.then(() => this.post('/w/' + this.id, JSON.stringify(s ? { i, s } : { i })));
    this.requests = next.catch(() => {});
    return next;
  }

  async read() {
    let content;
    try { content = await this.post('/r/' + this.id, undefined, 50000); }
    catch (error) {
      if (this.abort.signal.aborted) throw error;
      await delay(250);
      content = await this.post('/r/' + this.id, undefined, 50000);
    }
    await delay(35);
    const frames = [];
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      try {
        const frame = JSON.parse(line);
        if (Array.isArray(frame.i) && (!frame.s || Array.isArray(frame.s))) frames.push(frame);
      } catch {
        throw new OnlineError('PlayOK returned an unreadable game update.', 502);
      }
    }
    return frames;
  }

  close() { this.abort.abort(); }
}

class PlayOkSession {
  constructor(connect = () => new PlayOkConnection()) {
    this.connect = connect;
    this.tables = new Map();
    this.rooms = [];
    this.status = 'offline';
    this.revision = 0;
  }

  snapshot() {
    return {
      status: this.status, message: this.message, user: this.user,
      busy: !!this.busy, guest: this.guest,
      tables: [...this.tables.values()].sort((a, b) => (b.running - a.running) || a.id - b.id),
      target: this.target, game: this.game, savedGame: this.savedGame, rooms: this.rooms, room: this.room,
    };
  }

  saveGame(game) {
    if (!game || !(game.moves.length || game.sgf || game.archive)) return;
    const { id, title, width, height, rules, komi, black, white, initial, initialTurn, moves, ownColor, sgf, archive } = game;
    const partial = game.phase !== 'finished';
    this.savedGame = structuredClone({ id, title, width, height, rules, komi, black, white, initial, initialTurn,
      moves, ownColor, sgf, archive, partial, result: partial ? null : game.result });
  }

  disconnect({ preserve = false } = {}) {
    this.connection?.close();
    this.connection = null;
    clearInterval(this.heartbeat);
    if (!preserve) {
      this.status = 'offline';
      this.message = '';
      this.user = null;
      this.guest = false;
      this.tables.clear();
      this.rooms = [];
      this.room = null;
      this.target = null;
      this.game = null;
      this.creating = false;
      this.resume = null;
    }
  }

  async login({ guest, username, password }) {
    if (safeDisconnect(this.game) && this.connection) throw new OnlineError('Finish your current game before switching accounts.');
    const name = String(username ?? '').trim();
    if (!guest && (!name || name.length > 80 || typeof password !== 'string' || !password || password.length > 256)) {
      throw new OnlineError('Enter your PlayOK username and password.', 400);
    }
    this.disconnect();
    this.status = 'connecting';
    this.guest = !!guest;
    return this.establish({ guest, name, password });
  }

  async establish({ guest, name, password, resume }) {
    const connection = this.connect();
    this.connection = connection;
    const deadline = resume ? setTimeout(() => connection.close(), 8000) : null;
    try {
      await connection.open(guest ? '' : name, guest ? '' : password, resume);
      for (let attempt = 0; this.status === 'connecting' && attempt < 4; attempt++) {
        for (const frame of await connection.read()) await this.receive(connection, frame);
      }
      if (this.status !== 'online' || (!guest && this.user?.name.toLowerCase() !== name.toLowerCase())) {
        throw new OnlineError('PlayOK did not confirm the selected account.', 401);
      }
      this.heartbeat = setInterval(() => {
        connection.send([]).catch(error => this.lost(connection, error));
      }, 30000);
      this.heartbeat.unref?.();
      void this.listen(connection);
    } catch (error) {
      if (this.connection === connection) {
        this.disconnect({ preserve: !!resume });
        if (resume) {
          this.status = 'disconnected';
          this.message = error.message;
        }
      }
      throw error;
    } finally { clearTimeout(deadline); }
  }

  lost(connection, error) {
    if (this.connection !== connection) return;
    this.saveGame(this.game);
    this.disconnect({ preserve: true });
    this.status = 'disconnected';
    this.message = error.message;
  }

  async listen(connection) {
    try {
      while (this.connection === connection) {
        for (const frame of await connection.read()) await this.receive(connection, frame);
      }
    } catch (error) { this.lost(connection, error); }
  }

  async receive(connection, { i, s = [] }) {
    if (this.connection !== connection) return;
    const [opcode, tableId] = i;
    if (opcode === 1) return connection.send([2]);
    if (opcode === 18) {
      if ((this.guest ? i[1] === 1 : i[1] === 0) && typeof s[0] === 'string' && s[0]) {
        this.user = { name: s[0] };
        const autoId = typeof s[2] === 'string' && /^\+[\w-]{1,256}$/.test(s[2]) ? s[2] : null;
        this.resume = { login: connection.login, cookie: connection.cookie, autoId };
        this.status = 'online';
        this.message = this.guest ? 'Connected as a guest' : 'Online';
      } else {
        throw new OnlineError('PlayOK did not authorize the connection.', 401);
      }
    }
    if (opcode === 32 && typeof s[0] === 'string') {
      const rooms = s[0].split('\n').flatMap(line => {
        const match = /^#(\d{1,6})(?:\.{3})?\s+(.{1,100})$/.exec(line.trim());
        return match ? [{ id: Number(match[1]), label: match[2] }] : [];
      });
      this.rooms = rooms;
      this.room = rooms[i[1]]?.id ?? null;
    }
    if (opcode === 71) {
      const [, intStride, textStride] = i;
      if (intStride < 4 || textStride < 3) return;
      this.tables.clear();
      for (let j = 3, k = 0; j + 3 < i.length; j += intStride, k += textStride) {
        this.upsert(i.slice(j, j + intStride), s.slice(k, k + textStride));
      }
    }
    if (opcode === 70) this.upsert(i.slice(1), s);
    if (opcode === 72) this.tables.delete(tableId);
    if (opcode === 73 && this.creating && Number.isInteger(tableId)) {
      this.creating = false;
      this.openTable(tableId);
    }
    if (this.target !== tableId || !this.game) return;
    const game = this.game;
    switch (opcode) {
      case 74:
        if (game.phase === 'finished') this.saveGame(game);
        this.target = null;
        this.game = null;
        break;
      case 81:
        if (s[0]) game.chat = [...game.chat, String(s[0]).slice(0, 900)].slice(-60);
        break;
      case 88: {
        const [, , seatFlags, flags, position] = i;
        game.tableConfirmed = true;
        game.ownColor = (seatFlags & 4) ? ['B', 'W'][position] ?? null : null;
        game.running = Boolean(flags & 1);
        if (game.running) {
          if (game.phase === 'finished') {
            game.result = null;
            game.resultText = '';
            game.archive = null;
            game.sgf = null;
            game.serverPhase = 'playing';
          }
          game.phase = game.serverPhase === 'scoring' ? 'scoring' : 'playing';
        } else {
          game.phase = game.moves.length || game.resultText ? 'finished' : 'waiting';
        }
        game.revision = ++this.revision;
        break;
      }
      case 89: {
        const options = Object.fromEntries(s.map((key, index) => [key, i[index + 2]]));
        if (tableModes.has(options.bs) && (game.width !== options.bs || !game.moves.length)) {
          game.width = game.height = options.bs;
          game.komi = defaultKomi(game.width);
          game.moves = decodeMoves(game.wireMoves, options.bs);
          game.revision = ++this.revision;
        }
        if (options.gtype !== undefined) game.rated = options.gtype === 1;
        if (options.ud !== undefined) game.allowsUndo = options.ud === 0;
        const operator = s.find(key => typeof key === 'string' && key.startsWith('op:'));
        if (operator !== undefined) game.operator = operator.slice(3);
        break;
      }
      case 90: {
        const update = readPlayokState(i, game.width);
        if (!update) break;
        game.pending = false;
        if (update.turn) game.turn = update.turn;
        game.serverPhase = update.phase;
        game.confirmScore = update.confirmScore;
        game.dead = update.dead;
        game.tick = update.tick;
        game.clocks = update.clocks;
        if (update.finished) {
          game.phase = 'finished';
          game.result = update.result;
          game.resultText = game.result === '0' ? 'Draw' :
            update.winner ? (update.winner === 'B' ? 'Black wins' : 'White wins') : 'Game finished';
        } else if (game.running) {
          game.phase = update.phase;
        }
        game.revision = ++this.revision;
        break;
      }
      case 91:
      case 92:
        if (opcode === 91) game.movesConfirmed = true;
        game.wireMoves = opcode === 91 ? i.slice(2) : game.wireMoves.concat(i.slice(2));
        game.moves = decodeMoves(game.wireMoves, game.width);
        game.pending = false;
        game.revision = ++this.revision;
        break;
      case 93:
        game.undo = i[2] === 2 && s[0] ? String(s[0]).slice(0, 140) : '';
        game.pending = false;
        break;
      case 94:
        if (game.phase === 'finished') this.attachRecord(game, s[0]);
        break;
      case 95:
        if (/^go\d+$/.test(s[0] ?? '')) {
          game.archive = s[0];
          game.sgf = null;
        }
        this.attachRecord(game, s[1]);
        break;
    }
  }

  attachRecord(game, text) {
    if (typeof text !== 'string' || text.length > 1000000 || !text.startsWith('(;')) return;
    game.sgf = text;
    const result = /\bRE\[([BW]\+(?:\d+(?:\.\d+)?|Resign|Time|R|T|F)|0|Void)\]/i.exec(text)?.[1];
    if (result) {
      game.result = result.replace(/Resign/i, 'R').replace(/Time/i, 'T');
      game.resultText = game.result === '0' ? 'Draw' : game.result;
    }
  }

  upsert(numbers, strings) {
    const table = playokTable(numbers, strings);
    if (!Number.isInteger(table.id)) return;
    this.tables.set(table.id, table);
    if (this.game?.id === table.id) {
      this.game.black.name = table.black || 'Black';
      this.game.white.name = table.white || 'White';
    }
  }

  openTable(id) {
    const table = this.tables.get(id);
    const size = table?.size ?? 19;
    this.target = id;
    this.game = {
      id, revision: ++this.revision, title: 'PlayOK table #' + id, phase: 'waiting',
      black: { name: table?.black || 'Black' }, white: { name: table?.white || 'White' },
      width: size, height: size, rules: 'AGA', komi: defaultKomi(size),
      turn: 'B', initialTurn: 'B', initial: { B: [], W: [] }, wireMoves: [], moves: [],
      ownColor: null, dead: [], chat: [], rated: null, pending: false, undo: '',
      running: false,
    };
  }

  async sendGame(command, args, clock = false) {
    if (this.game.pending) throw new OnlineError('Waiting for PlayOK to confirm your previous action.');
    this.game.pending = true;
    const game = this.game;
    try {
      const elapsed = Math.min(65535, Math.max(0, Math.floor((Date.now() - (game.tick || Date.now())) / 100)));
      await this.connection.send([command, game.id, ...args, ...(clock ? [elapsed] : [])]);
    } finally {
      // A reply normally clears the pending move. Re-enable Sync if the server rejects it silently.
      setTimeout(() => { if (game === this.game) game.pending = false; }, 3500).unref?.();
    }
  }

  requireGame(body) {
    const game = this.game;
    if (!game || game.id !== body.id) throw new OnlineError('Open a PlayOK table first.');
    if (body.revision !== undefined && body.revision !== game.revision) {
      throw new OnlineError('The board changed. Check the current position and try again.');
    }
    return game;
  }

  async action(body) {
    if (this.busy) throw new OnlineError('Wait for the current PlayOK request to finish.');
    this.busy = true;
    try { return await this.perform(body); }
    finally { this.busy = false; }
  }

  async reconnect() {
    if (this.status !== 'disconnected' || !this.resume || !this.user) {
      throw new OnlineError('Sign in to PlayOK again to restore the connection.');
    }
    const previous = this.game;
    const id = this.target;
    if (id) this.openTable(id);
    const reopened = this.game;
    const needsTableSync = () => this.game === reopened && (!reopened.tableConfirmed ||
      (reopened.running && (!reopened.movesConfirmed || !reopened.tick)));
    this.tables.clear();
    this.status = 'connecting';
    try {
      await this.establish({ guest: this.guest, name: this.user.name, resume: this.resume });
      if (!id || this.game !== reopened) return;
      if (needsTableSync()) {
        await this.connection.send([72, id, 1]);
        const deadline = Date.now() + 3500;
        while (this.connection && needsTableSync() && Date.now() < deadline) {
          await delay(100);
        }
      }
      if (!this.connection || needsTableSync()) {
        throw new OnlineError('PlayOK could not restore the table. You can review the saved moves or sign out and try again.');
      }
    } catch (error) {
      if (this.connection) this.lost(this.connection, error);
      this.target = id;
      this.game = previous;
      throw error;
    }
  }

  async perform(body) {
    const { action } = body;
    if (action === 'login') return this.login(body);
    if (action === 'reconnect') return this.reconnect();
    if (action === 'logout') {
      if (safeDisconnect(this.game) && this.connection) throw new OnlineError('Finish your current PlayOK game before signing out.');
      if (this.game?.phase === 'finished') this.saveGame(this.game);
      if (this.target && this.connection) await this.connection.send([73, this.target]).catch(() => {});
      return this.disconnect();
    }
    if (!this.connection || this.status !== 'online') throw new OnlineError('Connect to PlayOK first.');
    const connection = this.connection;
    if (action === 'room') {
      const id = integer(body.id, 1, 1000000, 'room number');
      if (!this.rooms.some(room => room.id === id)) throw new OnlineError('Choose a listed PlayOK room.');
      if (this.target) throw new OnlineError('Leave the current table before changing rooms.');
      if (id !== this.room) return connection.send([20], ['/join #' + id + '...']);
      return;
    }
    if (action === 'create') {
      if (this.target) throw new OnlineError('Leave the current table first.');
      this.creating = true;
      try { return await connection.send([71]); }
      finally { setTimeout(() => { this.creating = false; }, 5000).unref?.(); }
    }
    if (action === 'open') {
      const id = integer(body.id, 1, 1000000, 'table number');
      if (this.game?.id === id) return;
      if (safeDisconnect(this.game)) throw new OnlineError('Finish your current game before opening another table.');
      if (this.game?.ownColor) throw new OnlineError('Stand up or leave your current table first.');
      if (this.target) await connection.send([73, this.target]);
      this.openTable(id);
      return connection.send([72, id]);
    }
    const game = this.requireGame(body);
    if (action === 'leave') {
      if (safeDisconnect(game)) throw new OnlineError('Finish your current game before leaving the table.');
      await connection.send([73, game.id]);
      if (this.game !== game) return;
      if (safeDisconnect(game)) throw new OnlineError('Your PlayOK game started while leaving the table.');
      if (game.phase === 'finished') this.saveGame(game);
      this.target = null;
      this.game = null;
      return;
    }
    if (action === 'sync') {
      if (game.ownColor) throw new OnlineError('PlayOK keeps a seated player’s board synchronized automatically.');
      return connection.send([72, game.id, 1]);
    }
    if (action === 'record') {
      if (game.phase !== 'finished') throw new OnlineError('The game is still in progress.');
      return connection.send([94, game.id]);
    }
    if (action === 'settings') {
      if (safeDisconnect(game) || this.user?.name !== game.operator) throw new OnlineError('Only the table host can change settings between games.');
      const size = integer(body.size, 9, 19, 'board size');
      if (!tableModes.has(size)) throw new OnlineError('Choose a PlayOK board size.', 400);
      await connection.send([82, game.id, body.rated === true ? 1 : 0], ['gtype']);
      return connection.send([82, game.id, size], ['bs']);
    }
    if (action === 'sit') {
      if (game.ownColor || ['playing', 'scoring'].includes(game.phase)) throw new OnlineError('Choose a vacant seat at an idle table.');
      return connection.send([83, game.id, integer(body.seat, 0, 1, 'seat')]);
    }
    if (action === 'chat') {
      if (this.guest) throw new OnlineError('Sign in with a PlayOK account to chat.');
      const message = String(body.message ?? '').trim();
      if (!message || message.length > 400 || /[\r\n]/.test(message) || message.startsWith('/')) {
        throw new OnlineError('Enter a single chat message under 400 characters.', 400);
      }
      return connection.send([81, game.id], [message]);
    }
    if (!game.ownColor) throw new OnlineError('Take a seat to play.');
    if (action === 'stand' || action === 'ready') {
      if (safeDisconnect(game)) throw new OnlineError('This action is unavailable during a game.');
      return connection.send(action === 'ready' ? [85, game.id] : [84, game.id, game.ownColor === 'B' ? 0 : 1]);
    }
    if (!safeDisconnect(game)) throw new OnlineError('Wait until the game begins.');
    if (action === 'resign') return this.sendGame(93, [4], true);
    if (action === 'undo') return this.sendGame(93, [1, 2], true);
    if (action === 'acceptUndo' && game.undo) return this.sendGame(93, [2, 2], true);
    if (action === 'declineUndo' && game.undo) return this.sendGame(93, [3, 2], true);
    if (game.turn !== game.ownColor) throw new OnlineError('Wait for your turn.');
    if (game.phase === 'scoring') {
      if (action === 'done') return this.sendGame(92, [0, game.confirmScore ? 1 : PASS], true);
      if (action === 'resumePlay') return this.sendGame(92, [0, game.confirmScore ? 0 : 441], true);
      if (action === 'mark' && !game.confirmScore) {
        const point = integer(body.point, 0, game.width * game.height - 1, 'intersection');
        return this.sendGame(92, [0, wirePoint(point, game.width)], true);
      }
    } else {
      if (action === 'pass') return this.sendGame(92, [0, PASS], true);
      if (action === 'move') {
        const point = integer(body.point, 0, game.width * game.height - 1, 'intersection');
        return this.sendGame(92, [0, wirePoint(point, game.width)], true);
      }
    }
    throw new OnlineError('This action is unavailable at the current PlayOK table.');
  }
}

module.exports = { PlayOkConnection, PlayOkSession };
