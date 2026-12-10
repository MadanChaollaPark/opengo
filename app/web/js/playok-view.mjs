import { api } from './engine.mjs';
import { download, element } from './ui.mjs';
import { clockLabel, onlineSgf } from './online-board.mjs';
import { OnlineSessionView } from './online-session-view.mjs';
import { parseSgf } from './sgf.mjs';

function archiveName(value) {
  return /^go\d{1,24}$/i.test(value) ? value + '.sgf' : '';
}

async function archiveRecord(value) {
  const url = new URL(String(value).trim());
  const record = url.searchParams.get('g');
  const name = record?.replace(/\.txt$/i, '');
  if (!['www.playok.com', 'playok.com', 'www.kurnik.pl', 'kurnik.pl'].includes(url.hostname) ||
      url.protocol !== 'https:' || url.username || url.password || url.port || url.pathname !== '/p/' ||
      !archiveName(name)) throw new Error('Enter a PlayOK Go record link.');
  const official = 'https://www.playok.com/p/?g=' + name + '.txt';
  const response = await api('fetch?url=' + encodeURIComponent(official));
  const bytes = Uint8Array.from(atob(response.base64), char => char.charCodeAt(0));
  const sgf = new TextDecoder().decode(bytes);
  if (!parseSgf(sgf).length) throw new Error('The PlayOK game record is unavailable.');
  return { sgf, name: archiveName(name) };
}

export class PlayOkView extends OnlineSessionView {
  constructor(section, openReview) {
    super('playok', section, openReview);
    section.querySelector('#playok-import').addEventListener('submit', event => this.import(event));
    this.role('room').addEventListener('change', event => this.send('room', { id: Number(event.target.value) }));
  }

  async submit(event) {
    const form = event.target;
    const action = form.dataset.form;
    if (!action) return;
    event.preventDefault();
    const values = new FormData(form);
    if (action === 'login') {
      this.send(action, { username: values.get('username'), password: values.get('password') });
      form.elements.password.value = '';
    } else if (action === 'open') {
      this.send(action, { id: Number(values.get('id')) });
    } else if (action === 'chat') {
      if (await this.gameAction(action, { message: values.get('message') })) form.reset();
    } else if (action === 'settings') {
      this.gameAction(action, { size: Number(values.get('size')), rated: values.get('rated') === '1' });
    }
  }

  async import(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const message = this.section.querySelector('#playok-import-error');
    const submit = form.querySelector('button[type="submit"]');
    message.hidden = true;
    submit.disabled = true;
    try {
      const { sgf, name } = await archiveRecord(form.elements.url.value);
      this.openReview(sgf, name);
    } catch (error) {
      message.textContent = error.message;
      message.hidden = false;
    } finally { submit.disabled = false; }
  }

  command(button) {
    const action = button.dataset.command;
    if (action === 'guest') return this.send('login', { guest: true });
    if (['create', 'logout', 'reconnect'].includes(action)) return this.send(action);
    if (action === 'resign' && !window.confirm('Resign from this PlayOK game?')) return;
    if (action === 'done' && !window.confirm('Confirm the score and dead stones?')) return;
    if (action === 'reviewSaved' || action === 'downloadSaved') return this.record(action === 'downloadSaved', this.state.savedGame);
    if ((action === 'review' || action === 'download') && this.state.game?.phase === 'finished') {
      return this.record(action === 'download', this.state.game);
    }
    if (action === 'sitBlack' || action === 'sitWhite') return this.gameAction('sit', { seat: action === 'sitBlack' ? 0 : 1 });
    return this.gameAction(action);
  }

  async record(saveToDisk, game) {
    if (!game) return;
    this.error('');
    try {
      let sgf = game.sgf;
      let name = `PlayOK-table-${game.id}${game.partial ? '-partial' : ''}.sgf`;
      if (!sgf && game.archive) {
        try { ({ sgf, name } = await archiveRecord('https://www.playok.com/p/?g=' + game.archive)); }
        catch (error) { if (!game.moves.length) throw error; }
      }
      sgf ||= onlineSgf(game);
      if (saveToDisk) download(sgf, 'application/x-go-sgf', name);
      else this.openReview(sgf, name, game.ownColor);
    } catch (error) { this.error(error.message); }
  }

  gameAction(action, data = {}) {
    const game = this.state.game;
    if (!game) return false;
    const revision = ['move', 'mark', 'pass', 'done', 'resumePlay', 'resign', 'undo', 'acceptUndo', 'declineUndo'].includes(action)
      ? game.revision : undefined;
    return this.send(action, { id: game.id, revision, ...data });
  }

  render() {
    if (!this.visible) return;
    const { status, message, game, savedGame, user, guest, tables = [], rooms = [], room } = this.state;
    const connected = status === 'online';
    const disconnected = status === 'disconnected';
    const busy = Boolean(this.working || this.state.busy);
    this.role('status').textContent = this.working === 'login' ? 'Connecting to PlayOK…' :
      user && connected ? `${user.name} · ${message}` : message || 'Connect to PlayOK.';
    this.role('signin').hidden = connected || disconnected;
    this.role('lobby').hidden = !connected && !disconnected;
    this.button('create').hidden = !connected;
    this.button('reconnect').hidden = !disconnected;
    this.button('reconnect').disabled = busy;
    const inGame = game?.ownColor && ['playing', 'scoring'].includes(game.phase);
    const showSaved = savedGame && !(connected && inGame && game.id === savedGame.id);
    this.role('saved-game').hidden = !showSaved;
    if (showSaved) {
      this.role('saved-title').textContent = 'Saved game · table #' + savedGame.id;
      this.role('saved-details').textContent = savedGame.partial
        ? `Partial record · ${savedGame.moves.length} moves received before disconnecting`
        : `${savedGame.moves.length} moves from the finished game`;
    }
    this.button('create').disabled = busy || !!game;
    this.button('logout').disabled = busy || (connected && !!inGame);
    this.button('guest').disabled = busy;
    this.role('rooms').hidden = !connected || rooms.length < 2;
    const roomControl = this.role('room');
    const roomKey = JSON.stringify(rooms);
    if (roomKey !== this.roomKey) {
      this.roomKey = roomKey;
      roomControl.replaceChildren(...rooms.map(entry => element('option', { value: entry.id }, entry.label)));
    }
    roomControl.value = String(room ?? '');
    roomControl.disabled = busy || !!game;
    this.form('login').querySelector('button[type=submit]').disabled = busy;
    this.form('open').querySelector('button[type=submit]').disabled = busy || !connected || !!game?.ownColor;
    this.renderList(tables, busy || !connected || !!game?.ownColor);
    this.role('empty').hidden = !!game;
    this.role('board-panel').hidden = !game;
    this.button('leave').hidden = !game || !connected || !!inGame;
    this.button('leave').disabled = busy;
    if (!game) {
      this.role('game-title').textContent = 'Game board';
      this.renderBoard(null, false);
      return;
    }
    const table = tables.find(entry => entry.id === game.id);
    this.role('game-title').textContent = `Table #${game.id} · ${game.width}×${game.height}`;
    this.role('black').textContent = game.black.name;
    this.role('white').textContent = game.white.name;
    this.role('black-clock').textContent = clockLabel(game.clocks?.B);
    this.role('white-clock').textContent = clockLabel(game.clocks?.W);
    const finished = game.phase === 'finished';
    const playing = game.phase === 'playing';
    const scoring = game.phase === 'scoring';
    const here = connected && !busy && !game.pending;
    const yourTurn = game.ownColor && game.turn === game.ownColor;
    this.role('seats').hidden = !connected || playing || scoring;
    const settings = this.form('settings');
    settings.hidden = !connected || playing || scoring || user?.name !== game.operator;
    const settingsKey = JSON.stringify([game.id, game.rated, game.width]);
    if (!settings.hidden && settingsKey !== this.settingsKey) {
      this.settingsKey = settingsKey;
      settings.elements.size.value = String(game.width);
      settings.elements.rated.value = game.rated ? '1' : '0';
    }
    settings.querySelector('button').disabled = !here;
    this.button('sitBlack').hidden = !!game.ownColor || !!table?.blackSeat;
    this.button('sitWhite').hidden = !!game.ownColor || !!table?.whiteSeat;
    this.button('stand').hidden = !game.ownColor;
    this.button('ready').hidden = !game.ownColor;
    for (const action of ['sitBlack', 'sitWhite', 'stand', 'resign', 'acceptUndo', 'declineUndo']) this.button(action).disabled = !here;
    this.button('ready').disabled = !here || !table?.blackSeat || !table?.whiteSeat;
    this.role('controls').hidden = !connected || !inGame;
    this.role('review').hidden = !finished || (!connected && !!showSaved);
    this.role('undo').hidden = !connected || !inGame || !game.undo;
    this.role('undo-text').hidden = !connected || !inGame || !game.undo;
    this.role('undo-text').textContent = game.undo;
    this.button('pass').hidden = !playing;
    this.button('pass').disabled = !here || !yourTurn;
    this.button('done').hidden = !scoring;
    this.button('done').disabled = !here || !yourTurn;
    this.button('resumePlay').hidden = !scoring;
    this.button('resumePlay').disabled = !here || !yourTurn;
    this.button('undo').hidden = !playing || !game.allowsUndo;
    this.button('undo').disabled = !here || !game.moves.length;
    const chat = this.role('chat');
    const chatKey = JSON.stringify(game.chat);
    if (chatKey !== this.chatKey) {
      this.chatKey = chatKey;
      chat.replaceChildren(...game.chat.map(message => element('p', {}, message)));
      chat.scrollTop = chat.scrollHeight;
    }
    this.form('chat').hidden = guest || !connected;
    this.form('chat').querySelector('button[type=submit]').disabled = busy;
    const label = disconnected ? 'Disconnected' : finished ? game.resultText || 'Game finished' :
      scoring ? game.confirmScore ? 'Confirm the score' : 'Scoring · select dead groups' :
      playing ? yourTurn ? 'Your turn' : game.turn === 'W' ? 'White to play' : 'Black to play' : 'Waiting for players';
    this.role('turn').textContent = label + ' · Move ' + game.moves.length;
    try { this.renderBoard(game, Boolean(here && yourTurn && (playing || (scoring && !game.confirmScore)))); }
    catch (error) { this.error(error.message); }
  }

  renderList(tables, disabled) {
    const key = JSON.stringify([tables, disabled]);
    if (key === this.listKey) return;
    this.listKey = key;
    const list = this.role('list');
    const table = element('table', { 'aria-label': 'PlayOK tables' });
    const body = table.createTBody();
    for (const entry of tables.slice(0, 150)) {
      const row = body.insertRow();
      const name = (entry.black || 'Open seat') + ' vs. ' + (entry.white || 'Open seat');
      row.insertCell().append(document.createTextNode(name), element('small', {},
        `#${entry.id} · ${entry.settings || entry.size + '×' + entry.size}`));
      const caption = entry.running ? 'Watch' : 'Open';
      const button = element('button', { type: 'button', 'aria-label': caption + ' table #' + entry.id }, caption);
      button.disabled = disabled;
      button.addEventListener('click', () => this.send('open', { id: entry.id }));
      row.insertCell().append(button);
    }
    list.replaceChildren(tables.length ? table : element('p', {}, 'No tables listed.'));
  }
}
