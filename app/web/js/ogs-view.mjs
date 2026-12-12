import { download, element } from './ui.mjs';
import { clockLabel, onlineSgf } from './online-board.mjs';
import { OnlineSessionView } from './online-session-view.mjs';

export function ogsGameId(value) {
  const input = String(value ?? '').trim();
  if (/^\d{1,10}$/.test(input)) return Number(input);
  try {
    const url = new URL(input);
    if (['online-go.com', 'www.online-go.com'].includes(url.hostname)) {
      const id = /^\/game\/(\d{1,10})\/?$/.exec(url.pathname)?.[1];
      if (id) return Number(id);
    }
  } catch { /* The caller reports an invalid game link. */ }
  return null;
}

function label(player, color = '') {
  return [player?.name || color || 'Open seat', player?.rank].filter(Boolean).join(' ');
}

export class OgsView extends OnlineSessionView {
  constructor(section, openReview) {
    super('ogs', section, openReview);
    this.list = 'games';
    this.form('challenge').elements.bot.addEventListener('change', event => {
      this.form('challenge').elements.opponent.value = event.target.value;
    });
  }

  async submit(event) {
    const form = event.target;
    const action = form.dataset.form;
    if (!action) return;
    event.preventDefault();
    const values = new FormData(form);
    switch (action) {
      case 'login':
        this.send('login', { username: values.get('username'), password: values.get('password') });
        form.elements.password.value = '';
        break;
      case 'automatch':
        this.send(action, { size: Number(values.get('size')), speed: values.get('speed'), rankDiff: Number(values.get('rankDiff')) });
        break;
      case 'challenge':
        this.send(action, { opponent: Number(values.get('opponent')), size: Number(values.get('size')) });
        break;
      case 'chat':
        if (await this.send(action, { id: this.state.game?.id, message: values.get('message') })) form.reset();
        break;
      case 'open': {
        const id = ogsGameId(values.get('game'));
        if (id) this.send(action, { id });
        else this.error('Enter an OGS game ID or an online-go.com/game link.');
        break;
      }
    }
  }

  async command(button) {
    const action = button.dataset.command;
    if (action === 'guest') return this.send('login', { guest: true });
    if (action === 'oauthStart') {
      if (await this.send(action) && this.state.authorizationUrl) window.location.assign(this.state.authorizationUrl);
      return;
    }
    if (['list', 'mine', 'history', 'invites'].includes(action)) {
      this.list = action === 'list' ? 'games' : action;
      return this.send(action, { list: button.dataset.list });
    }
    if (['pass', 'undo', 'acceptUndo', 'cancelUndo', 'resign', 'done', 'resumePlay'].includes(action)) {
      if (action === 'resign' && !window.confirm('Resign from this OGS game?')) return;
      if (action === 'done' && !window.confirm('Confirm the score and dead stones?')) return;
      return this.gameAction(action);
    }
    if (action === 'logout' && this.state.game?.ownColor && ['playing', 'scoring'].includes(this.state.game.phase) &&
        !window.confirm('Sign out while your OGS game is in progress?')) return;
    if (action === 'review' || action === 'download') {
      const game = this.state.game;
      if (game?.phase !== 'finished') return;
      const sgf = onlineSgf(game);
      const filename = 'OGS-' + game.id + '.sgf';
      if (action === 'download') download(sgf, 'application/x-go-sgf', filename);
      else this.openReview(sgf, filename, game.ownColor);
      return;
    }
    return this.send(action);
  }

  gameAction(action, data = {}) {
    const game = this.state.game;
    if (game?.ownColor) return this.send(action, { id: game.id, revision: game.revision, ...data });
  }

  render() {
    if (!this.visible) return;
    const { status, message, game, user, restoring, search, outgoing, stats, chat = [], bots = [] } = this.state;
    const connected = status === 'online';
    const disconnected = status === 'disconnected';
    const busy = Boolean(this.working || this.state.busy);
    this.role('status').textContent = this.working === 'login' ? 'Signing in to OGS…' :
      restoring && connected ? 'Waiting for the current OGS board. Try Sync board if needed.' :
      search ? 'Searching for an opponent…' : user && connected ? `${label(user)} · ${message || 'Online'}` : message || 'Connect to OGS.';
    this.role('signin').hidden = connected || disconnected;
    this.role('lobby').hidden = !connected && !disconnected;
    this.role('account').hidden = !user;
    this.button('oauthStart').hidden = !this.state.oauthAvailable;
    this.button('reconnect').hidden = !disconnected;
    this.button('cancelAutomatch').hidden = !search;
    this.button('cancelChallenge').hidden = !outgoing;
    this.role('stats').hidden = !stats?.sample;
    if (stats?.sample) {
      const decided = stats.wins + stats.losses;
      const percent = decided ? Math.round(100 * stats.wins / decided) + '% wins · ' : '';
      this.role('stats').textContent = percent +
        `${stats.wins} W · ${stats.losses} L · ${stats.draws} draws · latest ${stats.sample} finished games`;
    }
    for (const button of this.section.querySelectorAll('button:not([data-list-item])')) button.disabled = busy;
    this.form('automatch').querySelector('button[type=submit]').disabled = busy || !!(search || outgoing || restoring) || !connected;
    this.form('challenge').querySelector('button[type=submit]').disabled = busy || !!(search || outgoing || restoring) || !connected;
    const signature = JSON.stringify(bots);
    if (signature !== this.botSignature) {
      this.botSignature = signature;
      this.form('challenge').elements.bot.replaceChildren(element('option', { value: '' }, 'Select a bot'),
        ...bots.slice(0, 50).map(bot => element('option', { value: bot.id }, label(bot))));
    }
    this.renderList(busy || !connected || (restoring && this.list === 'invites'));
    this.role('empty').hidden = !!game;
    this.role('board-panel').hidden = !game;
    this.button('sync').hidden = !connected || !this.state.target || game?.phase === 'finished';
    if (!game) {
      this.role('game-title').textContent = this.state.target ? 'Loading game #' + this.state.target : 'Game board';
      this.renderBoard(null, false);
      return;
    }
    this.role('game-title').textContent = `Game #${game.id} · ${game.width}×${game.height}`;
    this.role('black').textContent = label(game.black, 'Black');
    this.role('white').textContent = label(game.white, 'White');
    this.role('black-clock').textContent = clockLabel(game.clocks?.B);
    this.role('white-clock').textContent = clockLabel(game.clocks?.W);
    const scoring = game.phase === 'scoring';
    const playing = game.phase === 'playing';
    const finished = game.phase === 'finished';
    const good = connected && !restoring && !busy && !game.movePending && !!game.ownColor;
    this.role('controls').hidden = !game.ownColor || finished;
    this.role('review').hidden = !finished;
    this.button('pass').hidden = !playing;
    this.button('pass').disabled = !good || game.turn !== game.ownColor;
    this.button('done').hidden = !scoring;
    this.button('done').disabled = !good || game.accepted.includes(game.ownColor);
    this.button('resumePlay').hidden = !scoring;
    this.button('resumePlay').disabled = !good;
    this.button('undo').hidden = !playing;
    this.button('undo').disabled = !good || game.moves.length === 0 || !!game.undo;
    this.role('undo').hidden = !game.undo || !game.ownColor || !playing;
    const sentUndo = game.undo?.sender === user?.id;
    this.role('undo-text').textContent = sentUndo ? 'Undo requested.' : 'Undo request';
    this.button('acceptUndo').hidden = sentUndo;
    this.button('acceptUndo').disabled = !good;
    this.button('cancelUndo').hidden = !!game.undo?.sender && !sentUndo;
    this.button('cancelUndo').disabled = !good;
    this.form('chat').hidden = !user || !connected || restoring;
    const chatKey = JSON.stringify(chat);
    if (chatKey !== this.chatKey) {
      this.chatKey = chatKey;
      const log = this.role('chat');
      log.replaceChildren(...chat.map(entry => element('p', {},
        (entry.sender ? entry.sender + ' · ' : '') + entry.body)));
      log.scrollTop = log.scrollHeight;
    }
    this.button('resign').disabled = !good;
    const boardMessage = finished ? 'Result ' + (game.result || 'pending') : disconnected ? 'Disconnected' :
      restoring ? 'Restoring board' : scoring ? 'Scoring · select dead groups' : playing ?
        (game.turn === game.ownColor ? 'Your turn' : game.turn === 'B' ? 'Black to play' : 'White to play') :
        'Waiting for opponent';
    this.role('turn').textContent = boardMessage + ' · Move ' + game.moves.length;
    try { this.renderBoard(game, good && (scoring || (playing && game.turn === game.ownColor))); }
    catch (error) { this.error(error.message); }
  }

  renderList(disabled) {
    const entries = this.state[this.list] ?? [];
    const key = JSON.stringify([entries, disabled, this.list]);
    if (key === this.listKey) return;
    this.listKey = key;
    const list = this.role('list');
    const table = element('table', { 'aria-label': this.list === 'invites' ? 'OGS invitations' : 'OGS games' });
    const body = table.createTBody();
    for (const entry of entries) {
      const row = body.insertRow();
      const name = this.list === 'invites' ? entry.name : label(entry.black) + ' vs. ' + label(entry.white);
      row.insertCell().append(document.createTextNode(name),
        element('small', {}, `#${entry.id} · ${entry.width ?? entry.size ?? '—'}×${entry.height ?? entry.size ?? '—'}` +
          (entry.result ? ' · ' + entry.result : '')));
      const actions = row.insertCell();
      const options = this.list === 'invites' ? [['Accept', 'accept'], ['Decline', 'decline']] :
        [[this.list === 'history' ? 'Open' : this.list === 'mine' ? 'Play' : 'Watch', 'open']];
      for (const [caption, action] of options) {
        const button = element('button', { type: 'button', 'data-list-item': '', 'aria-label': caption + ' ' + name }, caption);
        button.disabled = disabled;
        button.addEventListener('click', () => this.send(action, { id: entry.id }));
        actions.append(button);
      }
    }
    list.replaceChildren(entries.length ? table : element('p', {},
      this.list === 'invites' ? 'No invitations.' : 'No games listed.'));
  }
}
