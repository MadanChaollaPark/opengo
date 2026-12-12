'use strict';

const net = require('node:net');
const { TelnetLines, commandReply, playerName, coordinate, pair, samePlayer, gameListRow, playerListRow,
  roomListRow, seekEntry, matchPreset, gameHeader, gameMove, matchOffer, gameEnding, pairTeams, nextPairPlayer } = require('./pandanet-protocol');
const { startReview, applyReviewLine, reviewSnapshot } = require('./pandanet-review');

const endpoint = { host: 'igs.joyjoy.net', port: 7777 };
const commandInterval = 275;
const commandTimeout = 12000;

class PandanetError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

function requiredInteger(value, min, max, label) {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new PandanetError(`${label} must be between ${min} and ${max}.`, 400);
  }
  return value;
}

function newGame(info, ownColor) {
  return { ...info, ownColor, phase: 'loading', moves: [], dead: [], done: [],
    completeHistory: false, clockAt: null, revision: 0 };
}

class PandanetSession {
  constructor(connect = () => net.createConnection(endpoint)) {
    this.connect = connect;
    this.status = 'offline';
    this.queue = [];
    this.games = [];
    this.players = [];
    this.offers = new Map();
    this.message = '';
    this.game = null;
    this.finished = null;
    this.stored = [];
    this.rooms = [];
    this.room = null;
    this.matchPresets = [];
    this.queueCounts = null;
    this.search = null;
    this.messages = [];
    this.messageId = 0;
    this.friends = new Set();
    this.ignored = new Set();
    this.contactsLoaded = false;
    this.profile = null;
    this.review = null;
    this.teams = new Map();
  }

  snapshot() {
    return { status: this.status, name: this.name ?? '', guest: this.guest ?? false,
      games: this.games, players: this.players, offers: [...this.offers.values()],
      game: this.game ? { ...this.game, pairTurn: nextPairPlayer(this.game) } : null,
      finished: this.finished, stored: this.stored, available: this.available, looking: this.looking,
      rooms: this.rooms, room: this.room, outgoing: this.outgoing, message: this.message,
      busy: this.busy ?? '', matchPresets: this.matchPresets, search: this.search, queueCounts: this.queueCounts,
      messages: this.messages, friends: [...this.friends], ignored: [...this.ignored], contactsLoaded: this.contactsLoaded,
      profile: this.profile, review: reviewSnapshot(this.review, this.name) };
  }

  signIn(body) {
    if (this.socket) throw new PandanetError('A Pandanet session is already open.');
    const guest = body?.guest === true;
    const username = guest ? 'guest' : String(body?.username ?? '').trim();
    const password = guest ? '' : body?.password;
    if (!playerName.test(username) || (!guest && (typeof password !== 'string' || !/^[\x21-\x7e]{1,80}$/.test(password)))) {
      throw new PandanetError('Enter your Pandanet username and password.', 400);
    }
    if (!guest && body?.allowPlaintext !== true) {
      throw new PandanetError('Confirm that you want to use Pandanet’s unencrypted IGS connection.', 400);
    }

    if (!samePlayer(this.name, username)) this.game = null;
    this.name = username;
    this.guest = guest;
    this.status = 'connecting';
    this.message = 'Connecting to Pandanet…';
    this.games = [];
    this.players = [];
    this.offers.clear();
    this.stored = [];
    this.rooms = [];
    this.room = null;
    this.matchPresets = [];
    this.queueCounts = null;
    this.search = null;
    this.available = undefined;
    this.looking = false;
    this.outgoing = null;
    this.messages = [];
    this.friends.clear();
    this.ignored.clear();
    this.contactsLoaded = false;
    this.profile = null;
    this.review = null;
    this.teams.clear();
    this.pairStarting = null;
    this.kibitz = null;
    this.sayGame = null;
    this.lineGameId = null;
    this.ownId = null;
    this.recovering = false;
    this.lastCommandAt = 0;
    this.authPhase = 'username';
    this.password = password;
    const socket = this.connect();
    this.socket = socket;
    socket.setNoDelay(true);
    const lines = new TelnetLines(line => this.onLine(line), response => socket.write(response));
    socket.on('data', data => {
      if (this.socket !== socket) return;
      try { lines.add(data); }
      catch (error) { this.disconnect(error.message); }
    });
    socket.on('error', () => {
      if (this.socket === socket) this.disconnect('Could not reach Pandanet. Check your connection and try again.');
    });
    socket.on('close', () => {
      if (this.socket === socket) this.disconnect(this.status === 'connecting'
        ? 'Pandanet closed the connection during sign-in.' : 'Pandanet disconnected. Sign in again to resume your game.');
    });
    this.loginTimer = setTimeout(() => this.disconnect('Pandanet did not respond to sign-in.'), commandTimeout);
  }

  disconnect(message = 'Signed out of Pandanet.') {
    const socket = this.socket;
    this.socket = null;
    this.password = undefined;
    this.status = 'offline';
    this.message = message;
    this.busy = '';
    this.games = [];
    this.players = [];
    this.offers.clear();
    this.outgoing = null;
    this.search = null;
    if (this.review) this.review.closed = true;
    this.reviewRequest = null;
    clearTimeout(this.loginTimer);
    clearTimeout(this.sendTimer);
    clearInterval(this.boardTimer);
    clearTimeout(this.pending?.timer);
    const entries = this.pending ? [this.pending, ...this.queue] : this.queue;
    this.queue = [];
    this.pending = null;
    for (const entry of entries) entry.reject(new PandanetError(message, 503));
    socket?.destroy();
  }

  write(command) {
    this.socket?.write(command + '\n');
  }

  // IGS terminates each command with a numbered prompt. Keep one command in
  // flight so lobby replies and full move histories cannot overlap.
  command(text) {
    if (!this.socket || this.status !== 'online') {
      return Promise.reject(new PandanetError('Sign in to Pandanet first.'));
    }
    return new Promise((resolve, reject) => {
      this.queue.push({ text, lines: [], resolve, reject });
      this.sendNext();
    });
  }

  sendNext() {
    if (this.pending || !this.queue.length || !this.socket) return;
    clearTimeout(this.sendTimer);
    const delay = Math.max(0, commandInterval - (Date.now() - this.lastCommandAt));
    this.sendTimer = setTimeout(() => {
      if (this.pending || !this.queue.length || this.status !== 'online') return;
      const entry = this.queue.shift();
      this.pending = entry;
      this.lastCommandAt = Date.now();
      if (entry.text.startsWith('moves ')) this.lineGameId = null;
      this.write(entry.text);
      entry.timer = setTimeout(() => this.disconnect('Pandanet stopped responding. Sign in again to resync the board.'), commandTimeout);
    }, delay);
  }

  authenticate(line) {
    if (/^(?:5\s+)?(?:invalid|incorrect) password\b/i.test(line)) {
      this.disconnect('Pandanet rejected the password. Use the same username and password as GoPanda2.');
    } else if (/unknown user|not a registered|account.*(?:suspended|disabled)/i.test(line)) {
      this.disconnect('Pandanet did not accept that account.');
    } else if (/throwing other copy out|already (?:logged|on|connected)/i.test(line)) {
      this.disconnect('Pandanet says this account is already online. Sign out of GoPanda2 and try again.');
    } else if (/^Login:$/i.test(line)) {
      if (this.authPhase !== 'username') {
        this.disconnect('Pandanet returned to the sign-in prompt. Check your credentials.');
        return;
      }
      this.authPhase = 'password';
      this.write(this.name);
    } else if (/^(?:Password:|1\s+1)$/i.test(line) && this.authPhase === 'password') {
      if (this.guest) {
        this.disconnect('Pandanet guest sign-in unexpectedly requested a password.');
        return;
      }
      this.authPhase = 'welcome';
      const password = this.password;
      this.password = undefined;
      this.write(password);
    } else if (/^Your account name is (\w+)\./i.test(line)) {
      const canonicalName = line.match(/^Your account name is (\w+)/i)[1];
      if (!this.guest && !samePlayer(this.name, canonicalName)) {
        this.disconnect('Pandanet opened a guest session. Check your username.');
        return;
      }
      this.name = canonicalName;
    } else if (/^(?:#>|1\s+[578])$/.test(line) && this.authPhase !== 'username') {
      if (this.authPhase === 'client') {
        if (!/^1\s+/.test(line)) {
          this.disconnect('Pandanet could not switch to client mode.');
          return;
        }
        clearTimeout(this.loginTimer);
        this.status = 'online';
        this.password = undefined;
        this.message = this.guest ? 'Signed in as a guest. Choose a game to watch.' : 'Signed in to Pandanet.';
        this.initialize().catch(error => {
          if (this.status === 'online') this.message = error.message;
        });
        this.boardTimer = setInterval(() => this.refreshOpponentMove(), 4500);
        this.boardTimer.unref?.();
      } else {
        this.authPhase = 'client';
        this.write('toggle client on');
        this.lastCommandAt = Date.now();
      }
    }
  }

  async initialize() {
    if (!this.guest) {
      // Support one active board and modern undo. Preserve the player's existing
      // choice about accepting challenges.
      await this.command('toggle singlegame on');
      await this.command('toggle newundo on');
      await this.command('toggle nmatch on');
    }
    await this.listGames();
    if (!this.guest) await this.listPlayers();
    await this.listRooms();
  }

  async refreshOpponentMove() {
    const { game } = this;
    if (this.pending || this.queue.length || this.busy || this.recovering) return;
    const search = this.search;
    if (search?.phase === 'searching' && search.mode !== 'pair' &&
        Date.now() - (search.checkedAt ?? search.verifiedAt ?? search.startedAt) >= 30000) {
      // Check the server roster, not just the last local action. IGS can
      // silently remove an entry or start a game without a creation notice.
      try {
        const listed = await this.refreshSeekList();
        if (this.search !== search) return;
        if (!listed) {
          await this.listGames();
          if (this.search === search && !this.ownId) {
            this.search = null;
            this.message = 'Pandanet no longer lists this search. Start a new search to try again.';
          }
        } else {
          delete search.checkedAt;
          search.verifiedAt = Date.now();
          this.message = 'Pandanet confirmed the search. Waiting for an opponent…';
        }
      } catch (error) {
        if (this.search === search) {
          search.checkedAt = Date.now();
          this.message = 'Could not refresh the Pandanet queue. ' + error.message;
        }
      }
      return;
    }
    if (this.search?.phase === 'found' && !this.ownId) {
      // A seek notification can precede (or replace) the match notice.
      try {
        await this.listGames();
        if (!this.ownId && this.search?.phase === 'found' && Date.now() - this.search.foundAt > 15000) {
          this.search = null;
          this.message = 'Pandanet did not open a game. Try searching again.';
        }
      } catch (error) { if (this.status === 'online') this.message = error.message; }
      return;
    }
    if (!game?.ownColor || game.ownColor === 'both' || game.phase !== 'playing' || !game.completeHistory) {
      if (Date.now() - this.lastCommandAt >= 240000) {
        try { await this.listGames(); }
        catch (error) { if (this.status === 'online') this.message = error.message; }
      }
      return;
    }
    const next = game.moves.at(-1)?.color === 'B' ? 'W' : 'B';
    if (game.teams ? samePlayer(nextPairPlayer(game), this.name) : next === game.ownColor) return;
    try { await this.syncMoves(game.id); }
    catch (error) {
      if (this.status === 'online') this.message = error.message;
    }
  }

  onContact(code, text) {
    if (code === 57) {
      const deleted = /^INFO:\s+(\w+) is removed from friend list\./i.exec(text);
      if (deleted) this.friends.delete(deleted[1].toLowerCase());
      else {
        const name = /^(\w+)\s+/.exec(text)?.[1];
        if (name && playerName.test(name) && !/^refuse$/i.test(name)) this.friends.add(name.toLowerCase());
      }
    } else if (code === 70) {
      const event = /^REFUSE (LIST|ADD|DEL)\s+(\w+)\b/.exec(text);
      if (!event) return;
      const [, action, name] = event;
      if (action === 'DEL') this.ignored.delete(name.toLowerCase());
      else if (playerName.test(name)) this.ignored.add(name.toLowerCase());
    }
  }

  onLine(line) {
    if (this.status === 'connecting') return this.authenticate(line);
    if (this.status !== 'online') return;
    if (/^1\s+\d+/.test(line)) {
      if (!this.pending) return;
      const entry = this.pending;
      if (!commandReply(entry.text, entry.lines)) {
        // The events have already been applied below. Do not let a prior
        // notification hide a subsequent empty reply (e.g. already canceled).
        if (entry.lines.every(({ code }) => [21, 24, 27, 39].includes(code))) entry.lines = [];
        return;
      }
      this.pending = null;
      clearTimeout(entry.timer);
      entry.resolve(entry.lines);
      this.sendNext();
      return;
    }
    const match = /^(\d+)\s+(.*)$/.exec(line);
    if (!match) {
      if (/^Enter Dead Groups:$/i.test(line)) this.startScoring();
      return;
    }
    const code = Number(match[1]), content = match[2];
    if (this.pending?.lines.length < 5000) this.pending.lines.push({ code, content });
    if (code === 2 || code === 9) {
      const teams = pairTeams(content);
      const id = this.lineGameId ?? this.ownId;
      if (teams && id) {
        this.teams.delete(id);
        this.teams.set(id, teams);
        if (this.teams.size > 60) this.teams.delete(this.teams.keys().next().value);
        if (this.game?.id === id) {
          this.game.teams = teams;
          this.game.ownColor = this.gameColor(this.game);
        }
        if (!this.ownId && !this.guest && Object.values(teams).flat().some(name => samePlayer(name, this.name))) {
          this.scheduleGame(id);
        }
      }
    }
    if (code === 57 || code === 70) return this.onContact(code, content);
    if (code === 56) return this.onReview(content);
    if (code === 15) return this.onMoveLine(content);
    if (code === 49) return this.onDeadStones(content);
    if ([11, 19, 24, 51].includes(code)) this.onChat(code, content);
    if (code === 63 && this.search && this.search.mode !== 'pair') {
      if (/^ENTRY\b/.test(content) && this.search.phase === 'starting') {
        this.search = { ...this.search, phase: 'searching', startedAt: Date.now() };
        this.message = 'Pandanet confirmed the search. Waiting for an opponent…';
      } else if (/^OPPONENT_FOUND\b/.test(content)) {
        this.search = { ...this.search, phase: 'found', foundAt: Date.now() };
        this.message = 'Opponent found. Opening the game…';
      } else if (this.search.phase !== 'found' && (/^ENTRY_CANCEL\b/.test(content) ||
          (/^ERROR\b/.test(content) && this.search.phase === 'starting'))) {
        this.search = null;
        this.message = content.startsWith('ERROR') ? content.replace(/^ERROR\s*/, '') : 'Opponent search ended.';
      }
      return;
    }
    if (code === 28) {
      const undo = /^Undo in game\s+(\d+)/i.exec(content);
      if (undo && this.game?.id === +undo[1]) this.resyncAfterUndo();
      return;
    }
    if ([9, 21].includes(code)) {
      const ending = gameEnding(content);
      if (ending) return this.endGame(ending);
    }
    if (code === 9) {
      const adjourned = /^Game\s+(\d+):\s*(\S+)\s+vs\s+(\S+)\s+has adjourned/i.exec(content);
      if (adjourned) {
        const [, id, white, black] = adjourned;
        this.endGame({ id: +id, white, black, adjourned: true });
        return;
      }
    }
    if (code === 48) {
      const match = /^Game\s+(\d+)\s+has been adjourned/i.exec(content);
      if (match) this.endGame({ id: +match[1], adjourned: true });
      return;
    }
    if (code === 20 && this.game?.phase === 'scoring') {
      const score = /:\s*([+-]?\d+(?:\.\d+)?)\s+to\s+.*:\s*([+-]?\d+(?:\.\d+)?)\s*$/i.exec(content);
      if (score) this.endGame({ id: this.game.id, result: this.scoreResult(+score[1], +score[2]) });
      return;
    }
    if (code === 24 && /^\*SYSTEM\*:/i.test(content)) {
      const text = content.replace(/^\*SYSTEM\*:\s*/i, '');
      if (/requests undo/i.test(text) && this.game?.ownColor && this.game.phase === 'playing') {
        this.game.undoRequested = true;
      }
      if (/canceled the (?:n?match) request|withdraws the match offer/i.test(text)) {
        const name = text.split(/\s+/)[0];
        this.offers.delete(name.toLowerCase());
      }
      if (/undo|lost.*connection|restart|adjourn/i.test(text)) this.message = text;
      if (/opponent has connected/i.test(text) && this.game?.phase === 'adjourned') this.message = text;
      return;
    }
    if (code === 36) {
      const offer = matchOffer(content);
      if (offer) this.offers.set(offer.name.toLowerCase(), offer);
      return;
    }
    if (code === 9 || code === 5) this.onNotice(content);
  }

  onNotice(text) {
    const creation = /^(?:Creating match\s+\[(\d+)\]|Match\s+\[(\d+)\].*accepted\.)/i.exec(text);
    if (creation && !this.guest) {
      this.scheduleGame(+(creation[1] ?? creation[2]));
      return;
    }
    if (/^Use </i.test(text)) {
      const offer = matchOffer(text);
      if (offer) this.offers.set(offer.name.toLowerCase(), offer);
      return;
    }
    const joined = /^(?:(?:You are now in|You have (?:joined|entered))\s+room\s*#?\s*(\d+))/i.exec(text);
    if (joined) this.room = +joined[1];
    const participation = /^(?:Set open to be (True|False)|Setting you (open|closed) for matches)/i.exec(text);
    if (participation) this.available = /^(true|open)$/i.test(participation[1] ?? participation[2]);
    const looking = /^Set looking to be (True|False)/i.exec(text);
    if (looking) this.looking = /^true$/i.test(looking[1]);
    if (/declines your request|withdraws the match offer|match with .*declined|not open to match/i.test(text)) {
      const other = text.split(/\s+/)[0];
      this.offers.delete(other.toLowerCase());
      this.outgoing = null;
      this.message = text;
    }
    if (/You can check your score with the score command|Enter Dead Groups/i.test(text)) this.startScoring();
    const done = /^(\S+) has typed done\./i.exec(text);
    if (done && this.game?.phase === 'scoring' && !this.game.done.some(name => samePlayer(name, done[1]))) {
      this.game.done.push(done[1]);
    }
    if (/^Game has been adjourned/i.test(text) && this.game?.ownColor) {
      this.endGame({ id: this.game.id, adjourned: true });
    }
    if (/^Your opponent has lost his\/her connection/i.test(text) && this.game?.ownColor) this.message = text;
    const lost = /^(\S+) (has resigned the game|has run out of time)\./i.exec(text);
    if (lost && ['playing', 'scoring'].includes(this.game?.phase) && this.game.ownColor) {
      const { black, white } = this.game;
      if (samePlayer(lost[1], black) || samePlayer(lost[1], white)) {
        this.endGame({ id: this.game.id, result: (samePlayer(lost[1], black) ? 'W+' : 'B+') +
          (lost[2].includes('resigned') ? 'R' : 'T') });
      }
    }
    const noCount = /^(\S+) lost the game\s+(\d+)\s+due to nocount-resignation/i.exec(text);
    if (noCount && this.game?.id === +noCount[2] && this.game.ownColor) {
      const { black, white } = this.game;
      const result = this.game.ownColor === 'both' ? '?' :
        samePlayer(noCount[1], black) ? 'W+R' : samePlayer(noCount[1], white) ? 'B+R' : '?';
      this.endGame({ id: this.game.id, result });
    }
    if (/^game completed\./i.test(text) && this.game?.phase === 'scoring' && this.game.ownColor) {
      this.endGame({ id: this.game.id, result: '?' });
    }
  }

  onReview(text) {
    const begin = /^(CREATE|DATA|STARTED_OBSERVED_REVIEW)\s+(\d+)\b/.exec(text);
    const request = this.reviewRequest;
    if (begin && request && (!request.id || +begin[2] === request.id)) {
      const id = +begin[2];
      if (this.review?.id !== id) this.review = startReview(id, request.size ?? 19,
        request.kind === 'create' ? this.name : '');
      this.reviewRequest = null;
    }
    if (this.review) applyReviewLine(this.review, text);
  }

  addMessage(scope, sender, text, { game, to } = {}) {
    if (!text) return;
    this.messages.push({ id: ++this.messageId, scope, sender, text: text.slice(0, 500), game, to });
    if (this.messages.length > 150) this.messages.shift();
  }

  onChat(code, text) {
    if (code === 51) {
      const match = /^Say in game\s+(\d+)/i.exec(text);
      this.sayGame = match ? +match[1] : null;
      return;
    }
    if (code === 11) {
      const header = /^Kibitz\s+(\S+).*?\[(\d+)\]/i.exec(text);
      if (header) this.kibitz = { sender: header[1], game: +header[2] };
      else if (this.kibitz) {
        const { sender, game } = this.kibitz;
        this.kibitz = null;
        if (!samePlayer(sender, this.name)) this.addMessage('game', sender, text.trim(), { game });
      }
      return;
    }
    const message = /^\*\s*([^*]+?)\s*\*:\s*(.+)$/.exec(text);
    if (!message || samePlayer(message[1], this.name) || /^SYSTEM$/i.test(message[1])) return;
    if (code === 19) {
      const game = this.sayGame ?? this.game?.id;
      this.sayGame = null;
      if (game) this.addMessage('game', message[1], message[2], { game });
    } else if (code === 24) {
      this.addMessage('direct', message[1], message[2], { to: this.name });
    }
  }

  startScoring() {
    if (this.game?.phase === 'playing' && this.game.ownColor) {
      this.game.phase = 'scoring';
      this.game.revision++;
      this.message = 'Mark the dead groups, then confirm the score.';
    }
  }

  onDeadStones(text) {
    const removed = /^Game\s+(\d+)\s+\S+\s+is removing @\s*([A-HJ-T]\d{1,2})\b/i.exec(text);
    if (removed && this.game?.id === +removed[1] && this.game.phase === 'scoring') {
      const point = removed[2].toUpperCase();
      if (!this.game.dead.includes(point)) this.game.dead.push(point);
    }
  }

  scoreResult(white, black) {
    const diff = black - white;
    return diff ? (diff > 0 ? 'B+' : 'W+') + Math.abs(diff) : '0';
  }

  endGame({ id, white, black, result, adjourned }) {
    if (this.game?.id !== id || (white && !samePlayer(white, this.game.white)) ||
        (black && !samePlayer(black, this.game.black))) return;
    if (adjourned && this.game.phase === 'finished') return;
    this.game = { ...this.game, phase: adjourned ? 'adjourned' : 'finished',
      result: result === '?' && this.game.result ? this.game.result : result, revision: this.game.revision + 1 };
    if (!adjourned && this.game.completeHistory) this.finished = this.game;
    if (this.game.ownColor) this.message = adjourned ? 'Game adjourned. Resume it when your opponent returns.'
      : 'Game complete. Open it in Studio to review.';
    this.ownId = null;
    this.outgoing = null;
    if (this.pairStarting === id) this.pairStarting = null;
    this.teams.delete(id);
  }

  gameColor(game) {
    if (this.guest) return null;
    const teams = game.teams ?? this.teams.get(game.id);
    if (teams?.B.some(name => samePlayer(name, this.name))) return 'B';
    if (teams?.W.some(name => samePlayer(name, this.name))) return 'W';
    if (samePlayer(game.black, this.name) && samePlayer(game.white, this.name)) return 'both';
    if (samePlayer(game.black, this.name)) return 'B';
    if (samePlayer(game.white, this.name)) return 'W';
    return null;
  }

  scheduleGame(id) {
    if (this.ownId === id || !Number.isSafeInteger(id)) return;
    if (this.search?.mode === 'pair') this.pairStarting = id;
    this.ownId = id;
    this.offers.clear();
    this.outgoing = null;
    const socket = this.socket;
    if (this.search) {
      this.search = { ...this.search, phase: 'found', foundAt: this.search.foundAt ?? Date.now() };
      this.message = 'Opponent found. Opening the game…';
    }
    this.loadGame(id, true).then(() => {
      if (this.socket === socket && this.ownId === id) this.search = null;
    }).catch(error => {
      if (this.status !== 'online' || this.socket !== socket) return;
      if (this.ownId === id) this.ownId = null;
      this.message = error.message;
    });
  }

  onMoveLine(text) {
    const header = gameHeader(text);
    if (header) {
      this.lineGameId = header.id;
      if (this.gameColor(header) && this.ownId !== header.id && this.game?.id !== header.id) this.scheduleGame(header.id);
      if (this.game?.id === header.id && !['finished', 'adjourned'].includes(this.game.phase)) {
        this.game.clock = header.clock;
        this.game.clockAt = Date.now();
      }
      return;
    }
    const game = this.game;
    if (game?.id !== this.lineGameId || !['playing', 'scoring'].includes(game?.phase)) return;
    // A full replay replaces the history atomically at its prompt.
    if (this.pending?.text === 'moves ' + game.id) return;
    const move = gameMove(text);
    if (!move) return;
    const previous = game.moves.at(-1);
    if (previous && move.index <= previous.index) return;
    if (move.index !== (previous ? previous.index + 1 : 0)) {
      this.resyncAfterUndo(false);
      return;
    }
    game.moves.push(move);
    game.revision++;
    game.undoRequested = false;
    if (move.handicap) game.handicap = move.handicap;
    if (game.moves.slice(-3).length === 3 && game.moves.slice(-3).every(item => item.value === 'pass')) this.startScoring();
  }

  async resyncAfterUndo(undo = true) {
    if (this.recovering || this.game?.phase === 'finished') return;
    this.recovering = true;
    if (undo) {
      this.game.dead = [];
      this.game.done = [];
      this.game.undoRequested = false;
      this.game.phase = 'playing';
    }
    this.game.completeHistory = false;
    try { await this.syncMoves(this.game.id); }
    catch (error) { if (this.status === 'online') this.message = error.message; }
    finally { this.recovering = false; }
  }

  async listGames() {
    const lines = await this.command('games');
    this.games = lines.filter(line => line.code === 7).map(line => gameListRow(line.content)).filter(Boolean);
    const own = this.games.find(game => this.gameColor(game));
    if (own && !this.ownId) this.scheduleGame(own.id);
    if (!own && !this.ownId && this.game?.ownColor && ['playing', 'scoring', 'loading'].includes(this.game.phase)) {
      this.endGame({ id: this.game.id, adjourned: true });
    }
  }

  async listPlayers() {
    const parse = lines => lines.filter(line => line.code === 42).map(line => playerListRow(line.content)).filter(Boolean);
    const modern = !this.guest && parse(await this.command('userlist'));
    this.players = modern?.length ? modern : parse(await this.command('user'));
    const mine = this.players.find(player => samePlayer(player.name, this.name));
    if (mine && !this.ownId) {
      this.available = mine.available;
      this.looking = mine.looking;
    }
  }

  async listRooms() {
    const lines = await this.command('room');
    this.rooms = lines.filter(line => line.code === 9).map(line => roomListRow(line.content)).filter(Boolean);
  }

  async refreshSeekList() {
    const entries = this.check(await this.command('seek entry_list'));
    if (!entries.some(({ code, content }) => code === 63 && /^ENTRY_LIST_END\b/.test(content))) {
      throw new PandanetError('Pandanet returned an incomplete entry list.');
    }
    let listed = false;
    const counts = {};
    for (const line of entries) {
      if (line.code !== 63 || !line.content.startsWith('ENTRY_LIST ')) continue;
      if (samePlayer(line.content.split(/\s+/)[1], this.name)) {
        listed = true;
        continue;
      }
      const entry = seekEntry(line.content);
      if (!entry) continue;
      const preset = this.matchPresets.find(item => item.main === entry.main &&
        item.overtime === entry.overtime && item.stones === entry.stones);
      if (!preset) continue;
      const bySize = counts[entry.size] ??= {};
      bySize[preset.id] = (bySize[preset.id] ?? 0) + 1;
    }
    this.queueCounts = counts;
    return listed;
  }

  async listMatchPresets() {
    this.check(await this.command('toggle seek on'));
    const lines = this.check(await this.command('seek config_list'));
    this.matchPresets = lines.filter(line => line.code === 63).map(line => matchPreset(line.content)).filter(Boolean);
    if (!this.matchPresets.length) throw new PandanetError('Pandanet did not return any matchmaking time controls.');
    this.queueCounts = null;
    try { await this.refreshSeekList(); }
    catch (error) {
      // A server that rejects the optional roster can still accept a seek.
      if (this.status !== 'online') throw error;
    }
  }

  async listStored() {
    const lines = this.check(await this.command('stored ' + this.name));
    const records = [];
    for (const { code, content } of lines) {
      if (code === 23) {
        const value = content.trim().split(/\s+/)[0];
        if (pair.test(value)) records.push(value);
      } else if (code === 54) {
        const names = /\b([A-Za-z][A-Za-z0-9_]{0,19})\s+(?:NR|BC|\d+[kdp][*?+]?)\s+([A-Za-z][A-Za-z0-9_]{0,19})\s+(?:NR|BC|\d+[kdp][*?+]?)(?=\s|$)/i.exec(content);
        if (names) records.push(names[1] + '-' + names[2]);
      }
    }
    this.stored = [...new Set(records)];
  }

  async loadGame(id, own = false) {
    const lines = await this.command('games ' + id);
    const info = lines.filter(line => line.code === 7).map(line => gameListRow(line.content))
      .find(game => game?.id === id) ?? this.games.find(game => game.id === id);
    if (!info) throw new PandanetError('That game is no longer listed on Pandanet.');
    const color = this.gameColor(info);
    if (!own && color) throw new PandanetError('Your game is being opened automatically.');
    if (!own && this.ownId !== null) throw new PandanetError('Your own match is starting.');
    if (own && !color && !this.teams.get(id)) {
      // Pair Go can deliver its four names in the subsequent moves response.
      const phase = this.pairStarting === id;
      if (!phase) throw new PandanetError('Pandanet reported a match with a different account.');
    }
    const previous = this.game;
    const game = newGame(info, color);
    game.teams = this.teams.get(id);
    this.game = game;
    if (!own && previous && !previous.ownColor && ['playing', 'scoring'].includes(previous.phase)) {
      await this.command('unobserve ' + previous.id);
    }
    try {
      if (!own) this.check(await this.command('observe ' + id));
      await this.syncMoves(id);
      if (own && !game.ownColor) throw new PandanetError('Pandanet did not confirm your seat.');
      if (this.game === game && game.ownColor) this.message = 'Match started.';
    } catch (error) {
      if (this.game === game) this.game = previous?.phase === 'loading' ? null : previous;
      throw error;
    }
  }

  async syncMoves(id) {
    const lines = await this.command('moves ' + id);
    if (this.game?.id !== id) return;
    this.check(lines);
    let header, currentId;
    const moves = new Map();
    for (const { code, content } of lines) {
      if (code !== 15) continue;
      const nextHeader = gameHeader(content);
      if (nextHeader) {
        currentId = nextHeader.id;
        if (currentId === id) header = nextHeader;
      } else if (currentId === id) {
        const move = gameMove(content);
        if (move) moves.set(move.index, move);
      }
    }
    if (!header) throw new PandanetError('Pandanet did not return the board. Try syncing again.');
    const full = [...moves.values()].sort((a, b) => a.index - b.index);
    if (full.some((move, index) => move.index !== index)) {
      throw new PandanetError('The game history is incomplete. Sync the board before playing.');
    }
    const game = this.game;
    const changed = !game.completeHistory || full.length !== game.moves.length ||
      full.some((move, index) => {
        const old = game.moves[index];
        return move.color !== old.color || move.value !== old.value || move.handicap !== old.handicap;
      });
    game.moves = full;
    game.clock = header.clock;
    game.clockAt = Date.now();
    if (changed) game.revision++;
    game.completeHistory = true;
    game.handicap = full[0]?.handicap ?? game.handicap;
    if (game.phase === 'loading') game.phase = 'playing';
    if (full.slice(-3).length === 3 && full.slice(-3).every(item => item.value === 'pass')) this.startScoring();
    if (game.phase === 'finished') this.finished = game;
  }

  check(lines) {
    const error = lines.find(({ code, content }) => (code === 5 &&
      !/^Setting you (?:open|closed) for matches\./i.test(content)) || (code === 63 && /^ERROR\b/.test(content)));
    if (error) throw new PandanetError(error.content.replace(/^ERROR\s*/i, ''));
    return lines;
  }

  currentGame(body, phases) {
    const game = this.game;
    if (!game?.ownColor || this.ownId !== game.id || !phases.includes(game.phase) ||
        body?.id !== game.id || body?.revision !== game.revision || !game.completeHistory) {
      throw new PandanetError('The position changed. Check the board and try again.');
    }
    return game;
  }

  async action(body) {
    const action = body?.action;
    if (action === 'login') return this.signIn(body);
    if (action === 'logout') return this.disconnect();
    if (this.status !== 'online') throw new PandanetError('Sign in to Pandanet first.');
    if (action === 'cancelAutomatch' && this.busy === 'automatch') {
      // A tab can close while the seek acknowledgement is still in flight.
      const request = this.search;
      await this.startingSearch;
      if (this.search?.phase === 'found' || this.ownId) return;
      if (!this.search || this.search.requestId !== request?.requestId) return;
    }
    if (this.busy) throw new PandanetError('Waiting for the current Pandanet command.');
    if (this.guest && !['games', 'players', 'observe', 'sync'].includes(action)) {
      throw new PandanetError('Sign in with an account to play.');
    }
    const socket = this.socket;
    this.busy = action;
    try {
      const operation = this.perform(action, body);
      if (action === 'automatch') this.startingSearch = operation;
      await operation;
    } finally {
      if (this.socket === socket) {
        this.startingSearch = null;
        this.busy = '';
      }
    }
  }

  async perform(action, body) {
    switch (action) {
      case 'games': return this.listGames();
      case 'players': return this.listPlayers();
      case 'stored': return this.listStored();
      case 'openReview':
      case 'createReview': {
        if (this.guest) throw new PandanetError('Sign in to use a shared Pandanet review.');
        this.ensureCanStartMatch();
        if (this.search || this.outgoing) throw new PandanetError('Cancel your current match request first.');
        if (this.review && !this.review.closed) throw new PandanetError('Close the current review first.');
        const create = action === 'createReview';
        const size = create ? requiredInteger(body.size, 9, 19, 'Board size') : null;
        if (create && ![9, 13, 19].includes(size)) throw new PandanetError('Choose a 9, 13, or 19 line review.');
        const id = create ? null : requiredInteger(body.id, 1, 1000000, 'Review number');
        this.reviewRequest = { kind: create ? 'create' : 'observe', id, size };
        try {
          const command = create ? 'review create ' + size : 'review wantto_observe ' + id;
          const reply = this.check(await this.command(command));
          this.checkReview(reply);
        } catch (error) {
          this.reviewRequest = null;
          throw error;
        }
        if (this.reviewRequest) this.message = 'Waiting for Pandanet to open the review.';
        return;
      }
      case 'reviewClose':
      case 'reviewGoto':
      case 'reviewMove':
      case 'reviewPass': {
        const review = this.review;
        if (!review || review.id !== body.id || review.closed || this.guest) {
          throw new PandanetError('Open a shared Pandanet review first.');
        }
        if (action === 'reviewClose') {
          this.checkReview(this.check(await this.command('review quit ' + review.id)));
          review.closed = true;
          return;
        }
        this.ensureCanStartMatch();
        if (!samePlayer(review.controller, this.name)) throw new PandanetError('Only the review controller can change the board.');
        if (body.revision !== review.revision) throw new PandanetError('The review changed. Check the board and try again.');
        if (action === 'reviewGoto') {
          if (!review.nodes.has(body.node)) throw new PandanetError('Choose an existing review node.', 400);
          return this.checkReview(this.check(await this.command('review goto ' + review.id + ' ' + body.node)));
        }
        const game = reviewSnapshot(review, this.name);
        const color = game.turn === 'B' ? 1 : 2;
        const point = action === 'reviewPass' ? null : requiredInteger(body.point, 0, review.size ** 2 - 1, 'Intersection');
        const x = point == null ? 20 : point % review.size + 1;
        const y = point == null ? 20 : Math.floor(point / review.size) + 1;
        return this.checkReview(this.check(await this.command('review addnode ' + [review.id, color, x, y].join(' '))));
      }
      case 'findPlayer': {
        if (this.guest) throw new PandanetError('Sign in to look up a Pandanet player.');
        const name = String(body.name ?? '').trim();
        if (!playerName.test(name)) throw new PandanetError('Enter a Pandanet player name.', 400);
        const lines = this.check(await this.command('stats ' + name));
        const profile = { name, rank: '', wins: null, losses: null, rating: '', ratedGames: null };
        let found = false;
        for (const { code, content } of lines) {
          if (code !== 9) continue;
          const field = /^\s*(Player|Rank|Wins|Losses|Rating|Rated Games)\s*:\s*(.*?)\s*$/i.exec(content);
          if (!field) continue;
          const [, key, value] = field;
          const label = key.toLowerCase();
          if (label === 'player' && samePlayer(name, value)) {
            profile.name = value;
            found = true;
          }
          if (label === 'rank') profile.rank = value.slice(0, 20);
          if (label === 'rating') profile.rating = value.slice(0, 60);
          if (/^\d+$/.test(value)) {
            if (label === 'wins') profile.wins = Number(value);
            if (label === 'losses') profile.losses = Number(value);
            if (label === 'rated games') profile.ratedGames = Number(value);
          }
        }
        if (!found) throw new PandanetError('Pandanet did not find that player.', 404);
        this.profile = profile;
        return;
      }
      case 'contacts': {
        if (this.guest) throw new PandanetError('Sign in to manage your Pandanet contacts.');
        this.check(await this.command('friend start'));
        this.check(await this.command('refuse list'));
        this.contactsLoaded = true;
        return;
      }
      case 'contact': {
        if (this.guest) throw new PandanetError('Sign in to manage your Pandanet contacts.');
        const name = String(body.name ?? '').trim();
        if (!playerName.test(name) || samePlayer(name, this.name) || !['friend', 'refuse'].includes(body.group) ||
            typeof body.add !== 'boolean') throw new PandanetError('Choose a player to update.', 400);
        const argumentsForAdd = body.group === 'friend' ? ' 1' : ' 1 1';
        const command = body.group + (body.add ? ' add ' : ' del ') + name + (body.add ? argumentsForAdd : '');
        this.check(await this.command(command));
        const contacts = body.group === 'friend' ? this.friends : this.ignored;
        if (body.add) contacts.add(name.toLowerCase());
        else contacts.delete(name.toLowerCase());
        return;
      }
      case 'broadcast': {
        this.ensureCanStartMatch();
        if (this.search || this.outgoing) throw new PandanetError('Cancel the search or challenge first.');
        if (![9, 13, 19].includes(body.size)) throw new PandanetError('Choose a 9, 13, or 19 line broadcast board.', 400);
        this.check(await this.command('teach ' + body.size));
        if (!this.ownId) await this.listGames();
        return;
      }
      case 'chat': {
        const text = typeof body.text === 'string' ? body.text.trim() : '';
        if (!text || Buffer.byteLength(text) > 360 || /[\x00-\x1f\x7f]/.test(text)) {
          throw new PandanetError('Enter one line of chat (up to 360 bytes).', 400);
        }
        if (body.scope === 'direct') {
          if (typeof body.to !== 'string' || !playerName.test(body.to)) throw new PandanetError('Enter a Pandanet player name.', 400);
          this.check(await this.command('tell ' + body.to + ' ' + text));
          this.addMessage('direct', this.name, text, { to: body.to });
        } else if (body.scope === 'game') {
          const game = this.game;
          if (!game || body.id !== game.id || !['playing', 'scoring'].includes(game.phase)) {
            throw new PandanetError('Open a live game to join its chat.');
          }
          this.check(await this.command((game.ownColor && game.ownColor !== 'both' ? 'say ' : 'kibitz ') + text));
          this.addMessage('game', this.name, text, { game: game.id });
        } else throw new PandanetError('Choose a chat recipient.', 400);
        return;
      }
      case 'matchPresets': return this.listMatchPresets();
      case 'pairAutomatch': {
        if (this.guest) throw new PandanetError('Sign in to enter Pair Go matchmaking.');
        this.ensureCanStartMatch();
        if (this.outgoing || this.search) throw new PandanetError('Cancel your current match request first.');
        const size = requiredInteger(body.size, 9, 19, 'Board size');
        if (![9, 13, 19].includes(size)) throw new PandanetError('Choose a 9, 13, or 19 line board.', 400);
        const weaker = requiredInteger(body.weaker, 0, 9, 'Weaker rank range');
        const stronger = requiredInteger(body.stronger, 0, 9, 'Stronger rank range');
        this.search = { mode: 'pair', phase: 'searching' };
        try { this.check(await this.command('pairseek entry - 0 ' + [size, weaker, stronger].join(' '))); }
        catch (error) {
          this.search = null;
          throw error;
        }
        if (this.search) this.message = 'Searching for a Pair Go match.';
        return;
      }
      case 'automatch': {
        this.ensureCanStartMatch();
        if (this.search || this.outgoing) throw new PandanetError('Cancel the pending search or challenge first.');
        if (!this.matchPresets.some(preset => preset.id === body.preset) || typeof body.rated !== 'boolean') {
          throw new PandanetError('Choose a Pandanet time control.', 400);
        }
        const roomSize = this.rooms.find(room => room.id === this.room)?.size;
        const size = body.size ?? roomSize ?? 19;
        if (![9, 13, 19].includes(size) || (roomSize && size !== roomSize)) {
          throw new PandanetError('Choose a board size allowed in this room.', 400);
        }
        const weaker = requiredInteger(body.weaker, 0, 9, 'Max weaker');
        const stronger = requiredInteger(body.stronger, 0, 9, 'Max stronger');
        const request = { preset: body.preset, size, weaker, stronger, rated: body.rated, phase: 'starting' };
        if (typeof body.requestId === 'string' && body.requestId.length <= 64) request.requestId = body.requestId;
        this.search = request;
        this.message = 'Waiting for Pandanet to confirm the search…';
        try {
          this.check(await this.command(`seek entry ${body.preset} ${size} ${weaker} ${stronger} ${Number(body.rated)}`));
        } catch (error) {
          if (this.search === request) {
            this.search = null;
            this.message = error.message;
          }
          throw error;
        }
        return;
      }
      case 'cancelAutomatch': {
        if (!this.search || this.search.phase !== 'searching') throw new PandanetError('There is no pending opponent search.');
        if (body.requestId && this.search.requestId !== body.requestId) throw new PandanetError('This is a different search.');
        const command = this.search.mode === 'pair' ? 'pairseek entry_cancel' : 'seek entry_cancel';
        const request = this.search;
        this.check(await this.command(command));
        if (this.search === request && request.mode !== 'pair') {
          // An empty prompt is not proof that the server removed the entry.
          if (await this.refreshSeekList() && this.search === request) {
            throw new PandanetError('Pandanet still lists your search. Try canceling again.');
          }
        }
        if (this.search === request) this.search = null;
        if (!this.search && !this.ownId) this.message = 'Opponent search canceled.';
        return;
      }
      case 'room': {
        this.ensureCanStartMatch();
        if (this.search) throw new PandanetError('Cancel the opponent search before leaving the room.');
        const id = requiredInteger(body.id, 0, 9999, 'Room');
        if (id && !this.rooms.some(room => room.id === id)) throw new PandanetError('Choose a public Pandanet room.');
        this.check(await this.command('join ' + id));
        this.room = id;
        this.message = id ? 'Joined ' + this.rooms.find(room => room.id === id).name + '.' : 'Returned to the main lobby.';
        await this.listGames();
        await this.listPlayers();
        return;
      }
      case 'sync': {
        if (!this.game || body.id !== this.game.id || !['playing', 'scoring'].includes(this.game.phase)) {
          throw new PandanetError('Choose a live game to sync.');
        }
        await this.syncMoves(this.game.id);
        return;
      }
      case 'observe': {
        if (this.ownId || (this.game?.ownColor && ['playing', 'scoring', 'loading'].includes(this.game.phase))) {
          throw new PandanetError('Finish or adjourn your current game before observing another.');
        }
        const id = requiredInteger(body.id, 1, 1000000, 'Game number');
        if (this.game?.id === id && !this.game.ownColor && this.game.phase === 'playing') return;
        return this.loadGame(id);
      }
      case 'challenge': {
        this.ensureCanStartMatch();
        if (this.search) throw new PandanetError('Cancel the opponent search before challenging a player.');
        const { name, color, size, main, overtime, handicap = 0, stones = 25 } = body;
        if (typeof name !== 'string' || !playerName.test(name) || samePlayer(name, this.name) || !['B', 'W', 'N'].includes(color)) {
          throw new PandanetError('Enter an opponent and pick a color.', 400);
        }
        if (![9, 13, 19].includes(size)) throw new PandanetError('Choose a 9, 13, or 19 line board.', 400);
        requiredInteger(main, 0, 180, 'Main time');
        requiredInteger(overtime, 1, 60, 'Overtime');
        requiredInteger(handicap, 0, 9, 'Handicap');
        requiredInteger(stones, 1, 50, 'Overtime stones');
        const target = this.players.find(player => samePlayer(player.name, name));
        const custom = handicap !== 0 || stones !== 25 || color === 'N';
        if (custom && target?.modern === false) {
          throw new PandanetError('This player accepts only classic challenges with even play, chosen colors, and 25 overtime stones.');
        }
        const modern = target?.modern ?? Boolean(this.room || custom);
        const command = modern ? `nmatch ${name} ${color} ${handicap} ${size} ${main * 60} ${overtime * 60} ${stones} 0 0 0` :
          `match ${name} ${color} ${size} ${main} ${overtime}`;
        this.check(await this.command(command));
        if (!this.ownId) {
          this.outgoing = { name, modern };
          this.message = 'Challenge sent to ' + name + '.';
        }
        return;
      }
      case 'cancelChallenge': {
        if (!this.outgoing) throw new PandanetError('There is no pending challenge.');
        const { name, modern } = this.outgoing;
        this.check(await this.command(modern ? 'nmatch _cancel' : 'decline ' + name));
        this.outgoing = null;
        this.message = 'Challenge canceled.';
        return;
      }
      case 'accept':
      case 'decline': {
        const offer = typeof body.name === 'string' && this.offers.get(body.name.toLowerCase());
        if (!offer) throw new PandanetError('This challenge is no longer available.');
        if (action === 'accept') this.ensureCanStartMatch();
        this.check(await this.command(action === 'accept' ? offer.command : 'decline ' + offer.name));
        this.offers.delete(offer.name.toLowerCase());
        return;
      }
      case 'availability': {
        if (typeof body.open !== 'boolean') throw new PandanetError('Choose whether to accept challenges.', 400);
        this.check(await this.command('toggle open ' + (body.open ? 'on' : 'off')));
        this.available = body.open;
        if (!body.open && this.looking) {
          this.check(await this.command('toggle looking off'));
          this.looking = false;
        }
        return;
      }
      case 'looking': {
        if (typeof body.looking !== 'boolean') throw new PandanetError('Choose whether you are looking for a game.', 400);
        if (body.looking && !this.available) {
          this.check(await this.command('toggle open on'));
          this.available = true;
        }
        this.check(await this.command('toggle looking ' + (body.looking ? 'on' : 'off')));
        this.looking = body.looking;
        return;
      }
      case 'resume': {
        this.ensureCanStartMatch();
        const names = typeof body.record === 'string' && pair.exec(body.record);
        if (!names || (!samePlayer(this.name, names[1]) && !samePlayer(this.name, names[2]))) {
          throw new PandanetError('Enter the stored game as WhitePlayer-BlackPlayer.', 400);
        }
        this.check(await this.command('load ' + names[1] + '-' + names[2]));
        if (!this.ownId) await this.listGames();
        return;
      }
      case 'move':
      case 'pass':
      case 'resign':
      case 'done':
      case 'mark':
      case 'undo':
      case 'declineUndo':
      case 'adjourn':
        return this.gameAction(action, body);
      default:
        throw new PandanetError('Unknown Pandanet action.', 400);
    }
  }

  ensureCanStartMatch() {
    if (this.ownId) throw new PandanetError('Your account is already in a game.');
  }

  checkReview(lines) {
    const problem = lines.find(({ code, content }) => code === 56 && /^ERROR\b/.test(content));
    if (problem) throw new PandanetError(problem.content.replace(/^ERROR\s*/, ''));
    return lines;
  }

  async gameAction(action, body) {
    const phases = ['mark', 'done'].includes(action) ? ['scoring'] :
      ['move', 'pass', 'declineUndo'].includes(action) ? ['playing'] : ['playing', 'scoring'];
    const game = this.currentGame(body, phases);
    if (game.done.some(name => samePlayer(name, this.name)) && ['mark', 'done'].includes(action)) {
      throw new PandanetError('Your score is already confirmed.');
    }
    const last = game.moves.at(-1);
    const next = last?.color === 'B' ? 'W' : 'B';
    if (['move', 'pass'].includes(action) && game.ownColor !== 'both' && game.ownColor !== next) {
      throw new PandanetError('Wait for your opponent to play.');
    }
    if (['move', 'pass'].includes(action) && game.teams && !samePlayer(nextPairPlayer(game), this.name)) {
      throw new PandanetError('Wait for your turn in the Pair Go rotation.');
    }

    let command;
    if (['move', 'mark'].includes(action)) {
      const point = body.point;
      const col = typeof point === 'string' ? 'ABCDEFGHJKLMNOPQRST'.indexOf(point[0]?.toUpperCase()) : -1;
      if (typeof point !== 'string' || !coordinate.test(point) || col < 0 || col >= game.size ||
          Number(point.slice(1)) > game.size) throw new PandanetError('Choose an intersection on the board.', 400);
      command = point.toUpperCase();
    } else if (action === 'undo') {
      command = game.phase === 'scoring' || game.ownColor === 'both' || game.undoRequested ? 'undo' : 'undoplease';
    } else if (action === 'declineUndo') {
      if (!game.undoRequested) throw new PandanetError('There is no pending undo request.');
      command = 'noundo';
    } else {
      command = action;
    }
    const lines = this.check(await this.command(command));
    if (action === 'done' && game.phase === 'scoring' && !game.done.some(name => samePlayer(name, this.name))) {
      game.done.push(this.name);
    }
    if (['undo', 'declineUndo'].includes(action)) game.undoRequested = false;
    if (action === 'resign' && !['finished', 'adjourned'].includes(this.game.phase) &&
        lines.some(line => line.code === 9 && /you have resigned/i.test(line.content))) {
      this.endGame({ id: game.id, result: game.ownColor === 'B' ? 'W+R' : 'B+R' });
    }
    if (['move', 'pass'].includes(action) && this.game?.id === game.id &&
        game.revision === body.revision && game.phase === 'playing') {
      await this.syncMoves(game.id);
      if (game.moves.at(-1)?.index === last?.index) throw new PandanetError('Pandanet did not confirm the move. Check the live board.');
    }
  }
}

module.exports = { PandanetSession, PandanetError };
