import { $, element, download } from './ui.mjs';
import { api } from './engine.mjs';
import { bindBoardPointer, boardGeometry, canvasSurface, drawBoard, placementPreview } from './board.mjs';
import { BLACK, WHITE, play } from './rules.mjs';
import { toGtp } from './coordinates.mjs';
import { completedPandanetSgf, pandanetRecord, resultsPercent } from './pandanet-game.mjs';
import { OnlineBoard, onlineSgf } from './online-board.mjs';

const prefix = 'pandanet-';
const ui = name => $(prefix + name);
const boardSettings = { coordinates: true, forceCoordinates: true, moveNumbers: 'none' };

function button(text, action) {
  const node = element('button', { type: 'button' }, text);
  node.addEventListener('click', action);
  return node;
}

function secondsText(seconds) {
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

export class PandanetView {
  constructor(openReview) {
    this.openReview = openReview;
    this.panel = $('pandanet');
    this.board = ui('board');
    this.filter = ui('filter');
    this.state = { games: [], players: [], offers: [], stored: [], rooms: [], matchPresets: [], messages: [] };
    this.table = 'games';
    this.visible = false;
    this.bind();
    this.resize = new ResizeObserver(() => this.paint());
    this.resize.observe(this.board);
    this.sharedBoard = new OnlineBoard(ui('shared-board'), (action, { point }) => {
      if (action === 'move') this.sharedAction('reviewMove', { point });
    }, error => this.showError(error));
  }

  show(visible) {
    this.visible = visible;
    this.panel.hidden = !this.visible;
    clearTimeout(this.pollTimer);
    if (this.visible) {
      this.render();
      this.poll();
      ui('title').setAttribute('tabindex', '-1');
      ui('title').focus();
    }
  }

  async poll() {
    if (!this.visible || this.polling) return;
    this.polling = true;
    try {
      if (!this.working) {
        const request = this.request;
        const state = await api('pandanet');
        if (!this.working && request === this.request) {
          this.state = state;
          this.render();
        }
      }
    } catch (error) {
      ui('status').textContent = error.message;
    } finally {
      this.polling = false;
      if (this.visible) this.pollTimer = setTimeout(() => this.poll(), 800);
    }
  }

  async send(action, options = {}) {
    if (this.working) return false;
    this.working = action;
    this.request = (this.request ?? 0) + 1;
    this.showError('');
    this.render();
    try {
      this.state = await api('pandanet', { method: 'POST', body: { action, ...options } });
      return true;
    } catch (error) {
      this.showError(error.message);
      return false;
    } finally {
      this.working = '';
      this.render();
    }
  }

  showError(message) {
    ui('error').textContent = message;
    ui('error').hidden = !message;
  }

  chooseTable(table) {
    this.table = table;
    this.filter.value = '';
    ui('filter-label').firstChild.data = table === 'players' ? 'Filter players' : 'Filter games';
    this.filter.placeholder = table === 'players' ? 'Player name or rank' : 'Player or game number';
    this.renderLobby();
    if (table === 'players') void this.loadContacts();
  }

  async loadContacts() {
    if (!this.state.players.length) await this.send('players');
    if (!this.state.guest && !this.state.contactsLoaded) await this.send('contacts');
  }

  contactsForAccount() {
    const name = this.state.guest ? '' : this.state.name?.toLowerCase() || '';
    if (name !== this.contactsAccount) {
      this.contactsAccount = name;
      this.contact = null;
      ui('friends').checked = false;
    }
    return { friends: this.state.friends ?? [], ignored: this.state.ignored ?? [] };
  }

  matchOptions() {
    const form = ui('automatch');
    if (form.hidden || this.state.search || !this.state.matchPresets?.length) return undefined;
    if (!form.reportValidity()) return null;
    const fields = form.elements;
    return { size: Number(fields.size.value), preset: Number(fields.preset.value), weaker: Number(fields.weaker.value),
      stronger: Number(fields.stronger.value), rated: fields.rated.checked };
  }

  async toggleContact(group) {
    const name = this.contact?.name;
    if (!name || !this.contactsAccount) return;
    const key = group === 'friend' ? 'friends' : 'ignored';
    await this.send('contact', { name, group, add: !this.contactsForAccount()[key].includes(name.toLowerCase()) });
  }

  bind() {
    ui('login').addEventListener('submit', event => {
      event.preventDefault();
      const { username, password, allowPlaintext } = event.currentTarget.elements;
      void this.send('login', { username: username.value, password: password.value,
        allowPlaintext: allowPlaintext.checked });
      password.value = '';
    });
    ui('guest').addEventListener('click', () => this.send('login', { guest: true }));
    ui('logout').addEventListener('click', () => {
      if (this.isMyLiveGame() && !window.confirm('Sign out during this match? Pandanet may adjourn the game.')) return;
      this.send('logout');
    });
    ui('challenge').addEventListener('submit', event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      this.send('challenge', { name: form.get('opponent').trim(), color: form.get('color'),
        size: Number(form.get('size')), main: Number(form.get('main')), overtime: Number(form.get('overtime')),
        handicap: Number(form.get('handicap')), stones: Number(form.get('stones')) });
    });
    ui('availability').addEventListener('click', () => this.send('availability', { open: !this.state.available }));
    ui('looking').addEventListener('click', () => this.send('looking', { looking: !this.state.looking }));
    ui('find').addEventListener('click', async () => {
      if (this.state.search) return;
      this.showMatch = !this.showMatch;
      this.renderLobby();
      if (this.showMatch && !await this.send('matchPresets')) {
        this.showMatch = false;
        this.renderLobby();
      }
    });
    ui('automatch').addEventListener('change', () => this.renderLobby());
    ui('automatch').addEventListener('submit', event => {
      event.preventDefault();
      const options = this.matchOptions();
      if (options) this.send('automatch', options);
    });
    ui('stop-search').addEventListener('click', () => this.send('cancelAutomatch'));
    ui('pair-automatch').addEventListener('submit', event => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      this.send('pairAutomatch', { size: Number(form.get('size')), weaker: Number(form.get('weaker')),
        stronger: Number(form.get('stronger')) });
    });
    ui('pair-stop').addEventListener('click', () => this.send('cancelAutomatch'));
    ui('broadcast').addEventListener('submit', event => {
      event.preventDefault();
      const size = Number(event.currentTarget.elements.size.value);
      if (window.confirm('Start a public broadcast board on Pandanet?')) this.send('broadcast', { size });
    });
    ui('shared-create').addEventListener('submit', event => {
      event.preventDefault();
      this.send('createReview', { size: Number(event.currentTarget.elements.size.value) });
    });
    ui('shared-open').addEventListener('submit', event => {
      event.preventDefault();
      this.send('openReview', { id: Number(event.currentTarget.elements.id.value) });
    });
    ui('shared-close').addEventListener('click', () => this.sharedAction('reviewClose'));
    ui('shared-pass').addEventListener('click', () => this.sharedAction('reviewPass'));
    ui('shared-export').addEventListener('click', () => {
      if (!this.state.review?.id) return;
      try { this.openReview(onlineSgf(this.state.review), 'Pandanet-review-' + this.state.review.id + '.sgf'); }
      catch (error) { this.showError(error.message); }
    });
    for (const [formId, scope] of [['direct-chat', 'direct'], ['game-message', 'game']]) {
      ui(formId).addEventListener('submit', async event => {
        event.preventDefault();
        const form = new FormData(event.currentTarget);
        const text = event.currentTarget.elements.text;
        if (await this.send('chat', { scope, to: form.get('to'), text: form.get('text'), id: this.state.game?.id })) text.value = '';
      });
    }
    ui('cancel-challenge').addEventListener('click', () => this.send('cancelChallenge'));
    ui('room-select').addEventListener('change', async event => {
      const id = Number(event.target.value);
      if (await this.send('room', { id })) {
        const room = this.state.rooms.find(item => item.id === id);
        if ([9, 13, 19].includes(room?.size)) ui('challenge').elements.size.value = room.size;
        if (!this.state.guest) this.chooseTable('players');
      }
    });
    ui('stored').addEventListener('click', async () => {
      this.showStored = !this.showStored;
      this.renderLobby();
      if (this.showStored) await this.send('stored');
    });
    ui('resume-by-name').addEventListener('submit', event => {
      event.preventDefault();
      this.send('resume', { record: event.currentTarget.elements.record.value.trim() });
    });
    for (const name of ['games', 'players']) ui(name).addEventListener('click', () => this.chooseTable(name));
    ui('friends').addEventListener('change', () => this.renderLobby());
    ui('player-lookup').addEventListener('submit', async event => {
      event.preventDefault();
      const name = event.currentTarget.elements.name.value;
      if (await this.send('findPlayer', { name })) {
        this.contact = this.state.profile;
        this.renderLobby();
      }
    });
    ui('friend').addEventListener('click', () => this.toggleContact('friend'));
    ui('ignore').addEventListener('click', () => this.toggleContact('refuse'));
    ui('contact-close').addEventListener('click', () => {
      this.contact = null;
      this.renderLobby();
    });
    ui('contact-message').addEventListener('click', () => {
      if (!this.contact) return;
      ui('account-tools').open = true;
      ui('direct-chat').elements.to.value = this.contact.name;
      ui('direct-chat').elements.text.focus();
    });
    ui('contact-challenge').addEventListener('click', () => {
      if (!this.contact) return;
      ui('challenge').elements.opponent.value = this.contact.name;
      ui('challenge').elements.opponent.focus();
    });
    ui('refresh').addEventListener('click', () => this.send(this.table));
    this.filter.addEventListener('input', () => this.renderLobby());
    ui('sync').addEventListener('click', () => this.send('sync', { id: this.state.game?.id }));
    ui('watch-move').addEventListener('input', event => {
      const index = Number(event.currentTarget.value);
      this.watchAt = index === this.state.game?.moves.length ? null : index;
      this.renderGame();
    });
    ui('watch-live').addEventListener('click', () => {
      this.watchAt = null;
      this.renderGame();
    });
    ui('pass').addEventListener('click', () => this.gameAction('pass'));
    ui('done').addEventListener('click', () => this.gameAction('done', 'Confirm these dead groups and submit the score to Pandanet?'));
    ui('resign').addEventListener('click', () => this.gameAction('resign',
      this.state.game?.ownColor === 'both' ? 'End this Pandanet broadcast?' : 'Resign this Pandanet game?'));
    ui('adjourn').addEventListener('click', () => this.gameAction('adjourn', 'Ask your opponent to adjourn this Pandanet game?'));
    ui('undo').addEventListener('click', () => this.gameAction('undo'));
    ui('declineUndo').addEventListener('click', () => this.gameAction('declineUndo'));
    ui('review').addEventListener('click', () => this.review());
    ui('download').addEventListener('click', () => this.review(true));
    bindBoardPointer(this.board, () => this.geometry, point => {
      if (point === this.hoverPoint && (point == null || this.cursor == null)) return;
      this.hoverPoint = point;
      if (point != null) this.cursor = null;
      if (this.interactive) this.paint();
    }, point => this.playAt(point));
    this.board.addEventListener('keydown', event => this.boardKey(event));
    this.board.addEventListener('blur', () => { this.cursor = null; this.paint(); });
  }

  gameAction(action, confirmText = '', options = {}) {
    const game = this.state.game;
    if (!game || (confirmText && !window.confirm(confirmText))) return;
    return this.send(action, { id: game.id, revision: game.revision, ...options });
  }

  sharedAction(action, options = {}) {
    const review = this.state.review;
    if (review) return this.send(action, { id: review.id, revision: review.revision, ...options });
  }

  isMyLiveGame() {
    const game = this.state.game;
    return game?.ownColor && ['loading', 'playing', 'scoring'].includes(game.phase);
  }

  boardKey(event) {
    if (!this.interactive || !this.record) return;
    const moves = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] };
    const size = this.record.position.width;
    if (event.key === 'Enter' && this.cursor != null) {
      event.preventDefault();
      this.playAt(this.cursor);
    } else if (event.key === 'Escape') {
      this.cursor = null;
    } else if (moves[event.key]) {
      event.preventDefault();
      const [dx, dy] = moves[event.key];
      const center = size >> 1;
      const current = this.cursor ?? this.record.position.last ?? center * size + center;
      const clamp = n => Math.max(0, Math.min(size - 1, n));
      this.cursor = clamp(Math.floor(current / size) + dy) * size + clamp(current % size + dx);
      this.board.setAttribute('aria-label', 'Pandanet Go board, ' + toGtp(this.cursor, size, size));
    } else return;
    this.paint();
  }

  playAt(point) {
    if (point == null || !this.interactive || !this.record) return;
    const { position, dead } = this.record;
    const value = toGtp(point, position.width, position.height);
    if (this.state.game.phase === 'scoring') {
      if (position.stones[point] && !dead.has(point)) this.gameAction('mark', '', { point: value });
      return;
    }
    const next = play(position, point);
    if (next.error) this.showError(next.error);
    else {
      this.cursor = null;
      this.gameAction('move', '', { point: value });
    }
  }

  render() {
    if (!this.visible) return;
    const { status, guest, message } = this.state;
    const connected = status === 'online';
    const offline = !status || status === 'offline';
    ui('status').textContent = this.working === 'login' ? 'Connecting…' : message || 'Connect to Pandanet.';
    ui('signin').hidden = !offline;
    ui('logout').hidden = offline;
    ui('room').hidden = !connected && !this.state.finished && !this.state.game;
    ui('play-options').hidden = !connected || guest;
    ui('logout').disabled = Boolean(this.working);
    ui('guest').disabled = Boolean(this.working);
    ui('login').querySelector('button[type="submit"]').disabled = Boolean(this.working);
    this.renderLobby();
    this.renderGame();
    this.renderShared();
  }

  renderShared() {
    const { review, status, busy } = this.state;
    const live = this.isMyLiveGame();
    const active = review?.phase === 'playing';
    const working = Boolean(busy || this.working);
    const shown = !!review && !live;
    const control = active && status === 'online' && !!review?.ownColor;
    ui('shared').hidden = !shown;
    for (const name of ['shared-create', 'shared-open']) {
      ui(name).querySelector('button').disabled = working || live || active || Boolean(this.state.search || this.state.outgoing);
    }
    if (!shown) return;
    ui('shared-title').textContent = review.title;
    ui('shared-status').textContent = (active ? review.controller ? 'Controller ' + review.controller : 'Watching' : 'Review closed') +
      ' · Move ' + review.moves.length;
    ui('shared-pass').hidden = !control;
    ui('shared-pass').disabled = working;
    ui('shared-close').hidden = !active || status !== 'online';
    ui('shared-close').disabled = working;
    const key = JSON.stringify([review.id, review.branches, control, working]);
    if (key !== this.sharedBranches) {
      this.sharedBranches = key;
      ui('shared-branches').replaceChildren(...(control ? review.branches.map(branch => {
        const link = button(branch.back ? 'Previous move' : 'Variation ' + branch.id,
          () => this.sharedAction('reviewGoto', { node: branch.id }));
        link.disabled = working;
        return link;
      }) : []));
    }
    try { this.sharedBoard.view(review, control && !working); } catch (error) { this.showError(error.message); }
  }

  renderLobby() {
    const { players, games, name, guest, status, available, offers: allOffers, stored, busy, rooms, room, outgoing, search,
      matchPresets = [] } = this.state;
    const { friends, ignored } = this.contactsForAccount();
    const offers = allOffers.filter(offer => !ignored.includes(offer.name.toLowerCase()));
    const working = Boolean(this.working || busy);
    const connected = status === 'online';
    const myGame = this.isMyLiveGame();
    const mine = players.find(player => player.name.toLowerCase() === name?.toLowerCase());
    ui('account').textContent = !connected ? '' : guest ? 'Guest' :
      mine ? `${name} · ${resultsPercent(mine)} wins` : name;
    ui('availability').textContent = available ? 'Challenges open' : 'Accept challenges';
    ui('availability').setAttribute('aria-pressed', String(Boolean(available)));
    ui('availability').disabled = !connected || working || myGame;
    ui('looking').setAttribute('aria-pressed', String(Boolean(this.state.looking)));
    ui('looking').disabled = !connected || working || myGame;
    ui('stored').disabled = !connected || working || myGame;
    ui('broadcast').querySelector('button').disabled = working || myGame || Boolean(search || outgoing);
    ui('direct-chat').querySelector('button').disabled = working;
    this.renderMessages(ui('direct-history'), this.state.messages?.filter(message => message.scope === 'direct' &&
      !ignored.includes(message.sender?.toLowerCase())) ?? []);
    ui('refresh').disabled = !connected || working;
    ui('challenge').querySelector('button[type="submit"]').disabled = working || myGame || Boolean(outgoing || search);
    this.renderAutomatch(matchPresets, search, working || myGame || Boolean(outgoing));
    ui('cancel-challenge').hidden = !outgoing;
    ui('cancel-challenge').disabled = working;
    const roomControl = ui('room-select');
    ui('room-field').hidden = !connected || guest || !rooms?.length;
    roomControl.disabled = working || myGame || Boolean(outgoing || search);
    const roomSignature = JSON.stringify(rooms);
    if (this.roomSignature !== roomSignature) {
      this.roomSignature = roomSignature;
      roomControl.replaceChildren(element('option', { value: 0 }, 'Main lobby'),
        ...(rooms ?? []).map(item => element('option', { value: item.id }, item.name)));
    }
    roomControl.value = String(room ?? 0);
    const offersBox = ui('offers');
    const offerSignature = JSON.stringify([offers, working, myGame, this.state.outgoing]);
    if (this.offerSignature !== offerSignature) {
      this.offerSignature = offerSignature;
      const offersUi = offers.map(offer => {
        const entry = element('div');
        const color = { B: ' · You play Black', W: ' · You play White', N: ' · Random colors' }[offer.color] ?? '';
        const accept = button('Accept', () => this.send('accept', { name: offer.name }));
        const decline = button('Decline', () => this.send('decline', { name: offer.name }));
        accept.disabled = working || myGame;
        decline.disabled = working;
        const actions = element('div', { class: 'pandanet-actions' });
        actions.append(accept, decline);
        entry.append(element('strong', {}, 'Challenge from ' + offer.name),
          element('p', {}, offer.details + color), actions);
        return entry;
      });
      offersBox.hidden = !offersUi.length;
      offersBox.replaceChildren(...offersUi);
    }
    const resume = ui('resume');
    ui('resume-by-name').hidden = !this.showStored;
    ui('resume-by-name').querySelector('button').disabled = working || myGame;
    const storedSignature = JSON.stringify([this.showStored, stored, working, myGame]);
    if (this.storedSignature !== storedSignature) {
      this.storedSignature = storedSignature;
      resume.hidden = !this.showStored;
      if (this.showStored) {
        const entries = stored.map(record => {
          const launch = button('Resume ' + record, () => this.send('resume', { record }));
          launch.disabled = working || myGame;
          return launch;
        });
        resume.replaceChildren(...(entries.length ? entries : [element('p', {}, 'No stored games.')]));
      }
    }

    ui('games').setAttribute('aria-pressed', String(this.table === 'games'));
    ui('players').setAttribute('aria-pressed', String(this.table === 'players'));
    ui('games').disabled = !connected || working;
    ui('players').disabled = !connected || working;
    ui('friends-field').hidden = !connected || guest;
    ui('player-lookup').hidden = !connected || guest || this.table !== 'players';
    ui('player-lookup').querySelector('button').disabled = working;
    const liveContact = players.find(player => player.name === this.contact?.name);
    const contact = this.contact && { ...this.contact, ...liveContact };
    ui('contact-card').hidden = !connected || guest || !contact;
    if (contact) {
      const username = contact.name.toLowerCase();
      const friend = friends.includes(username);
      const mute = ignored.includes(username);
      const self = username === name?.toLowerCase();
      ui('friend').disabled = working || self;
      ui('ignore').disabled = working || self;
      ui('contact-message').disabled = working || self;
      ui('contact-challenge').disabled = working || self || !liveContact?.available || myGame;
      const percent = resultsPercent(contact);
      ui('contact-summary').textContent = [contact.name, contact.rank, percent !== '—' ? percent + ' wins' : '',
        contact.rating ? 'Rating ' + contact.rating : ''].filter(Boolean).join(' · ');
      ui('friend').textContent = friend ? 'Remove friend' : 'Add friend';
      ui('friend').setAttribute('aria-pressed', String(friend));
      ui('ignore').textContent = mute ? 'Unmute player' : 'Mute player';
      ui('ignore').setAttribute('aria-pressed', String(mute));
    }
    const query = this.filter.value.trim().toLowerCase();
    const onlyFriends = !guest && ui('friends').checked;
    const data = this.table === 'games' ? games : players;
    const signature = JSON.stringify([this.table, query, working, myGame, connected, guest, name, data, friends, onlyFriends]);
    if (this.tableSignature === signature) return;
    this.tableSignature = signature;
    const list = ui('list');
    if (!connected) {
      list.replaceChildren(element('p', {}, 'Sign in to load the lobby.'));
      return;
    }
    const matching = data.filter(item => {
      const names = this.table === 'games' ? [item.black, item.white] : [item.name];
      if (onlyFriends && !names.some(player => friends.includes(player.toLowerCase()))) return false;
      const text = this.table === 'games' ?
        `${item.id} ${item.black} ${item.white} ${item.blackRank} ${item.whiteRank}` : `${item.name} ${item.rank}`;
      return text.toLowerCase().includes(query);
    });
    if (this.table === 'players') matching.sort((a, b) =>
      Number(friends.includes(b.name.toLowerCase())) - Number(friends.includes(a.name.toLowerCase())) ||
      Number(b.looking) - Number(a.looking) || Number(b.available) - Number(a.available) || a.name.localeCompare(b.name));
    if (!matching.length) {
      list.replaceChildren(element('p', {}, query ? 'No matches.' : onlyFriends ? 'No friends in this list.' :
        this.table === 'players' ? 'No players loaded.' : 'No live games loaded.'));
      return;
    }
    const table = element('table', { 'aria-label': this.table === 'games' ? 'Live games' : 'Pandanet players' });
    const header = table.createTHead().insertRow();
    for (const title of this.table === 'games' ? ['Game', 'Move', ''] : ['Player', 'Wins', '']) {
      header.append(element('th', { scope: 'col' }, title));
    }
    const body = table.createTBody();
    for (const item of matching.slice(0, 100)) {
      const row = body.insertRow();
      if (this.table === 'games') {
        const playersText = `${item.black} ${item.blackRank} vs. ${item.white} ${item.whiteRank}`;
        row.insertCell().append(document.createTextNode(playersText),
          element('small', {}, `#${item.id} · ${item.size}×${item.size} · ${item.observers} watching`));
        row.insertCell().textContent = item.count;
        const watch = button('Watch', async () => {
          const ok = await this.send('observe', { id: item.id });
          if (ok) ui('match-title').scrollIntoView({ block: 'nearest' });
        });
        watch.setAttribute('aria-label', 'Watch ' + playersText);
        watch.disabled = working || myGame;
        row.insertCell().append(watch);
      } else {
        const status = item.rank + (friends.includes(item.name.toLowerCase()) ? ' · Friend' : '') +
          (item.looking ? ' · Looking' : item.available ? ' · Available' : '');
        const mine = item.name.toLowerCase() === name?.toLowerCase();
        const player = guest || mine ? document.createTextNode(item.name) : button(item.name, () => {
          this.contact = item;
          this.renderLobby();
          ui('contact-summary').scrollIntoView({ block: 'nearest' });
        });
        if (player.nodeType === 1) player.className = 'pandanet-player-link';
        row.insertCell().append(player, element('small', {}, status));
        const percent = row.insertCell();
        percent.textContent = resultsPercent(item);
        percent.title = `${item.wins} wins · ${item.losses} losses`;
        const challenge = button('Select', () => {
          const opponent = ui('challenge').elements.opponent;
          opponent.value = item.name;
          opponent.focus();
        });
        challenge.setAttribute('aria-label', 'Select ' + item.name + ' as opponent');
        challenge.disabled = working || myGame || !item.available;
        if (!guest && !mine) row.insertCell().append(challenge);
      }
    }
    list.replaceChildren(table);
    if (matching.length > 100) list.append(element('p', {}, `Showing 100 of ${matching.length}. Filter to see more.`));
  }

  renderAutomatch(presets, search, disabled) {
    const pairSearch = search?.mode === 'pair';
    const open = !pairSearch && Boolean(this.showMatch || search);
    ui('find').setAttribute('aria-expanded', String(open));
    ui('find').disabled = disabled || Boolean(search);
    ui('automatch').hidden = !open;
    ui('pair-automatch').querySelector('button[type="submit"]').disabled = disabled || !!search;
    ui('pair-stop').hidden = !pairSearch;
    ui('pair-stop').disabled = disabled;
    if (pairSearch) ui('pair-options').open = true;
    const select = ui('presets');
    const signature = JSON.stringify(presets);
    if (this.presetSignature !== signature) {
      this.presetSignature = signature;
      const previous = select.value;
      select.replaceChildren(...presets.map(preset => element('option', { value: preset.id },
        `${preset.main / 60} min + ${preset.overtime / 60} min / ${preset.stones} stones`)));
      if (presets.some(item => String(item.id) === previous)) select.value = previous;
    }
    const size = ui('search-size');
    const roomSize = this.state.rooms.find(item => item.id === this.state.room)?.size;
    if (this.searchRoom !== this.state.room) {
      this.searchRoom = this.state.room;
      size.value = String(roomSize || 19);
    }
    const detail = ui('search-detail');
    detail.hidden = !search || pairSearch;
    if (search && !pairSearch) {
      if (search.preset != null) {
        select.value = String(search.preset);
        size.value = String(search.size);
        const fields = ui('automatch').elements;
        fields.weaker.value = search.weaker;
        fields.stronger.value = search.stronger;
        fields.rated.checked = search.rated;
      }
      const elapsed = Math.max(0, Math.floor((Date.now() - search.startedAt) / 1000));
      detail.textContent = search.phase === 'found' ? 'Opponent found · Opening board…' :
        search.phase === 'starting' ? 'Waiting for confirmation…' :
        (search.checkedAt ? 'Queue status unknown' : search.verifiedAt ? 'Listed on Pandanet' : 'Search confirmed') +
          ' · ' + search.size + '×' + search.size + ' · ' + secondsText(elapsed);
    }
    for (const field of ui('automatch').querySelectorAll('input, select')) field.disabled = disabled || Boolean(search);
    size.disabled ||= Boolean(roomSize);
    const count = ui('queue-count');
    count.hidden = !this.state.queueCounts || !presets.length;
    if (!count.hidden) {
      const n = this.state.queueCounts[size.value]?.[select.value] ?? 0;
      count.textContent = n + ' other ' + (n === 1 ? 'entry' : 'entries') +
        ' for this board and time across all ranks and rooms.';
    }
    ui('start-search').hidden = Boolean(search);
    ui('start-search').disabled = disabled || !presets.length;
    ui('stop-search').hidden = !search;
    ui('stop-search').disabled = disabled || search?.phase !== 'searching';
  }

  renderGame() {
    const { game, finished, status, busy, name } = this.state;
    const active = this.isMyLiveGame();
    const connected = status === 'online';
    const working = Boolean(this.working || busy);
    const scoring = game?.phase === 'scoring';
    const live = connected && game?.phase === 'playing';
    const myColor = game?.ownColor === 'B' ? BLACK : WHITE;
    if (this.boardGame !== game?.id) {
      this.boardGame = game?.id;
      this.watchAt = null;
      this.cursor = this.hoverPoint = null;
    }
    const inReview = game && !game.ownColor && this.watchAt != null;
    const moves = inReview ? game.moves.slice(0, this.watchAt) : game?.moves;
    const key = game ? JSON.stringify([game.id, game.black, game.white, game.phase, moves, game.dead, game.result]) : '';
    const positionChanged = this.recordKey !== key;
    if (positionChanged) {
      this.recordKey = key;
      this.record = null;
      try { this.record = pandanetRecord(inReview ? { ...game, moves, dead: [] } : game); }
      catch (error) { this.showError(error.message); }
    }
    const position = this.record?.position;
    const pairTurn = game?.teams && game.pairTurn;
    const ownTurn = live && active && (game.ownColor === 'both' || (game.teams ?
      pairTurn?.toLowerCase() === this.state.name?.toLowerCase() : position?.next === myColor));
    const done = Boolean(game?.done.some(player => player.toLowerCase() === name?.toLowerCase()));
    ui('room').toggleAttribute('data-on-board', Boolean(game));
    ui('game').hidden = !game;
    ui('empty').hidden = Boolean(game);
    ui('review-actions').hidden = !finished?.completeHistory;
    ui('sync').hidden = !connected || (!live && !scoring);
    ui('sync').disabled = working;
    if (!game) {
      ui('match-title').textContent = 'Game board';
      this.interactive = false;
      return;
    }
    ui('match-title').textContent = `Game #${game.id} · ${game.size}×${game.size}`;
    ui('black').textContent = game.teams?.B.join(' / ') ?? (game.black + (game.blackRank ? ' ' + game.blackRank : ''));
    ui('white').textContent = game.teams?.W.join(' / ') ?? (game.white + (game.whiteRank ? ' ' + game.whiteRank : ''));
    const watchControl = ui('watch-move');
    ui('watch-controls').hidden = Boolean(game.ownColor || !game.moves.length);
    watchControl.max = game.moves.length;
    watchControl.value = this.watchAt ?? game.moves.length;
    ui('watch-live').disabled = !inReview;
    ui('game-chat').hidden = !connected || this.state.guest || !['playing', 'scoring'].includes(game.phase);
    ui('game-message').querySelector('button').disabled = working;
    this.renderMessages(ui('game-history'),
      this.state.messages?.filter(message => message.scope === 'game' && message.game === game.id &&
        !this.state.ignored?.includes(message.sender?.toLowerCase())) ?? []);
    const interactive = Boolean(active && connected && !working && game.completeHistory &&
      position && (ownTurn || (scoring && !done)));
    const interactionChanged = this.interactive !== interactive;
    this.interactive = interactive;
    this.board.toggleAttribute('data-interactive', this.interactive);
    ui('controls').hidden = !active || !connected;
    ui('pass').hidden = scoring;
    ui('pass').disabled = !this.interactive;
    ui('done').hidden = !scoring;
    ui('done').disabled = working || done;
    ui('undo').textContent = game.undoRequested ? 'Accept undo' : scoring ? 'Undo last group' :
      game.ownColor === 'both' ? 'Undo' : 'Request undo';
    ui('undo').disabled = working || !game.completeHistory || done;
    ui('declineUndo').hidden = !game.undoRequested;
    ui('declineUndo').disabled = working;
    ui('resign').textContent = game.ownColor === 'both' ? 'End broadcast' : 'Resign';
    ui('resign').disabled = working || !game.completeHistory;
    ui('adjourn').disabled = working || !game.completeHistory;
    const turn = position?.next === BLACK ? 'Black' : 'White';
    const move = position?.moveCount ? ` · Move ${position.moveCount}` : '';
    const text = inReview ? 'Replaying observed game' :
      game.phase === 'finished' ? 'Result ' + (game.result ?? 'pending') :
      game.phase === 'adjourned' ? 'Adjourned' :
      !connected ? 'Disconnected. Sign in again to resume.' :
      !game.completeHistory ? 'Syncing moves with Pandanet…' :
      scoring ? done ? 'Score confirmed. Waiting for your opponent.' : 'Scoring · select dead groups' :
      game.ownColor === 'both' ? turn + ' to play · Broadcast' :
      active ? ownTurn ? 'Your turn · ' + turn : 'Waiting for ' + (pairTurn || turn) : (pairTurn || turn) + ' to play';
    const turnText = text + move;
    if (ui('turn').textContent !== turnText) ui('turn').textContent = turnText;
    for (const [color, key] of [['B', 'black'], ['W', 'white']]) {
      const clock = game.clock?.[color];
      const running = live && game.completeHistory && turn === (color === 'B' ? 'Black' : 'White');
      const elapsed = running && game.clockAt ? Math.max(0, Math.floor((Date.now() - game.clockAt) / 1000)) : 0;
      const remaining = clock ? Math.max(0, clock.seconds - elapsed) : 0;
      ui(key + '-clock').textContent = clock ? `${secondsText(remaining)}${clock.stones ? ' / ' + clock.stones + ' stones' : ''} · ${clock.captures} captured` : '';
    }
    if (positionChanged || interactionChanged || !this.geometry) this.paint();
  }

  renderMessages(log, messages) {
    const signature = JSON.stringify(messages.map(message => message.id));
    if (log.dataset.messages === signature) return;
    log.dataset.messages = signature;
    log.replaceChildren(...messages.map(message => {
      const row = element('p');
      const outgoing = message.scope === 'direct' && message.sender === this.state.name;
      row.append(element('strong', {}, outgoing ? 'To ' + message.to : message.sender),
        document.createTextNode(' · ' + message.text));
      return row;
    }));
    log.scrollTop = log.scrollHeight;
  }

  paint() {
    if (!this.visible || !this.record) return;
    const { width, height } = this.board.getBoundingClientRect();
    if (!width || !height) return;
    const { position, dead } = this.record;
    this.geometry = boardGeometry(position.width, position.height, width, height, true);
    const context = canvasSurface(this.board, width, height);
    const hover = this.interactive && this.state.game.phase === 'playing'
      ? placementPreview(position, this.cursor ?? this.hoverPoint) : undefined;
    drawBoard({ position, node: { props: {} }, settings: boardSettings, dead,
      hover, cursor: this.cursor }, width, height, context);
  }

  review(downloadOnly = false) {
    const game = this.state.finished;
    try {
      const sgf = completedPandanetSgf(game);
      if (!sgf) return;
      const filename = ('Pandanet ' + game.black + ' vs ' + game.white).replace(/[^A-Za-z0-9 _-]/g, '_') + '.sgf';
      if (downloadOnly) download(sgf, 'application/x-go-sgf', filename);
      else {
        this.openReview(sgf, filename, game.ownColor);
      }
    } catch (error) { this.showError(error.message); }
  }
}
