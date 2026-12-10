import { clockLabel, onlineSgf } from './online-board.mjs';
import { OnlineSessionView } from './online-session-view.mjs';
import { download, element } from './ui.mjs';

const name = player => player.name + (player.rank ? ' ' + player.rank : '');

export class KgsView extends OnlineSessionView {
  constructor(section, openReview) {
    super('kgs', section, openReview);
  }

  async submit(event) {
    const form = event.target;
    const action = form.dataset.form;
    if (!action) return;
    event.preventDefault();
    if (action === 'login') {
      const { username, password } = form.elements;
      this.send(action, { username: username.value, password: password.value });
      password.value = '';
    } else if (action === 'automatch') {
      this.send(action, { estimate: form.elements.estimate.value });
    } else if (action === 'open') {
      this.send(action, { id: form.elements.id.valueAsNumber });
    } else if (action === 'chat' && await this.gameAction('chat', { text: form.elements.message.value })) {
      form.reset();
    }
  }

  command(button) {
    const action = button.dataset.command;
    if (action === 'logout' || action === 'cancelAutomatch') return this.send(action);
    const game = this.state.game;
    if (!game) return;
    if (action === 'review' || action === 'download') {
      try {
        const sgf = onlineSgf(game);
        const filename = 'KGS-' + game.id + '.sgf';
        if (action === 'review') this.openReview(sgf, filename, game.ownColor);
        else download(sgf, 'application/x-go-sgf', filename);
      } catch (error) { this.error(error.message); }
      return;
    }
    if (action === 'resign' && !window.confirm('Resign from this KGS game?')) return;
    this.gameAction(action);
  }

  gameAction(action, fields = {}) {
    const game = this.state.game;
    return !!game && this.send(action, { id: game.id, revision: game.revision, ...fields });
  }

  render() {
    if (!this.visible) return;
    const { status, target, game, user, message, games = [], estimate, search } = this.state;
    const connected = status === 'online';
    const busy = Boolean(this.working || this.state.busy);
    const playing = game?.phase === 'playing';
    const scoring = game?.phase === 'scoring';
    const active = Boolean(game?.ownColor && (playing || scoring));
    this.role('status').textContent = this.working === 'login' ? 'Connecting to KGS…'
      : connected ? name(user) + ' · ' + (search ? 'Searching for an opponent' : message) : message || 'Sign in to KGS.';
    this.role('signin').hidden = connected;
    this.role('lobby').hidden = !connected;
    this.form('login').querySelector('button').disabled = busy;
    this.button('logout').disabled = busy || active;
    const form = this.form('automatch');
    form.querySelector('button[type="submit"]').disabled = busy || !!search || active;
    const rank = form.elements.estimate;
    rank.required = !user?.rank;
    this.role('estimate').hidden = !rank.required;
    if (estimate && !rank.value) rank.value = estimate;
    this.button('cancelAutomatch').hidden = !search;
    this.button('cancelAutomatch').disabled = busy;
    this.form('open').querySelector('button').disabled = busy || active;
    this.renderList(games, busy || active);

    this.role('empty').hidden = Boolean(game);
    this.role('board-panel').hidden = !game;
    this.role('game-title').textContent = game ? `Game #${game.id} · ${game.width}×${game.height}`
      : target ? 'Loading game #' + target : 'Game board';
    if (!game) {
      this.renderBoard(null, false);
      return;
    }
    this.role('black').textContent = name(game.black);
    this.role('white').textContent = name(game.white);
    this.role('black-clock').textContent = clockLabel(game.clocks?.B);
    this.role('white-clock').textContent = clockLabel(game.clocks?.W);
    this.role('turn').textContent = (game.phase === 'finished' ? 'Result ' + (game.result || 'pending')
      : game.adjourned ? 'Adjourned'
      : scoring ? 'Scoring · select dead groups'
      : game.canMove ? 'Your turn'
      : game.turn === 'W' ? 'White to play' : 'Black to play') + ' · Move ' + game.moves.length;
    this.role('controls').hidden = !active || game.adjourned;
    this.role('review').hidden = game.phase !== 'finished';
    this.button('pass').hidden = !playing;
    this.button('pass').disabled = busy || game.pending || !game.canMove;
    this.button('done').hidden = !scoring;
    this.button('done').disabled = busy || !game.canScore;
    this.button('undo').textContent = game.undo ? 'Accept undo' : 'Request undo';
    this.button('undo').disabled = busy || game.pending || !playing || !game.moves.length;
    this.button('resign').disabled = busy || game.pending;
    const chatKey = JSON.stringify(game.chat);
    if (chatKey !== this.chatKey) {
      this.chatKey = chatKey;
      this.role('chat').replaceChildren(...game.chat.map(entry => element('p', {}, entry.name + ' · ' + entry.text)));
    }
    this.form('chat').querySelector('button').disabled = busy;
    try {
      this.renderBoard(game, connected && !busy && !game.pending && !game.adjourned &&
        (playing && game.canMove || scoring && game.canScore));
    } catch (error) { this.error(error.message); }
  }

  renderList(games, disabled) {
    const key = JSON.stringify([games, disabled]);
    if (key === this.listKey) return;
    this.listKey = key;
    const list = this.role('list');
    if (!games.length) {
      list.replaceChildren(element('p', {}, 'No KGS games listed.'));
      return;
    }
    const table = element('table', { 'aria-label': 'Live KGS games' });
    const rows = table.createTBody();
    for (const game of games) {
      const row = rows.insertRow();
      const title = game.title || name(game.black) + ' vs. ' + name(game.white);
      row.insertCell().append(document.createTextNode(title), element('small', {},
        `#${game.id} · ${game.size}×${game.size} · ${game.moves} moves`));
      const watch = element('button', { type: 'button', 'aria-label': 'Watch KGS game ' + game.id }, 'Watch');
      watch.disabled = disabled;
      watch.addEventListener('click', () => this.send('open', { id: game.id }));
      row.insertCell().append(watch);
    }
    list.replaceChildren(table);
  }
}
