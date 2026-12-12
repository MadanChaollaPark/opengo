import { readGameFile } from './tygem.mjs';
import { Game } from './game.mjs';
import { analysisConfig, analysisSegments } from './review.mjs';
import { serializeSgf } from './sgf.mjs';
import { drawBoard } from './board.mjs';

// Keep authenticated play top-level. Third-party cookies in embedded frames can prevent
// sign-in, and opening another game room can disconnect a player mid-game.
export class TygemRoom {
  get open() { return Boolean(this.child && !this.child.closed); }

  launch(openWindow) {
    if (this.open) {
      this.child.focus();
      return true;
    }
    const child = openWindow('about:blank', '_blank');
    if (!child) return false;
    try {
      // Detach the opener before allowing a third-party document to load.
      child.opener = null;
      if (child.opener !== null) throw new Error('Could not detach the game room.');
      child.location.replace('http://web.tygem.com/');
      this.child = child;
      return true;
    } catch {
      child.close();
      return false;
    }
  }
}

export function setupTygem(root, { review, download, preferences }) {
  const get = id => root.querySelector('#tygem-' + id);
  const room = new TygemRoom();
  const button = get('open');
  const watch = get('watch');
  const embed = get('embed');
  const slot = get('frame');
  let monitor;
  const refresh = () => {
    const label = room.open ? 'Return to game room' : 'Open game room';
    if (button.textContent !== label) button.textContent = label;
    button.disabled = !watch.hidden;
    embed.disabled = room.open || !watch.hidden;
    if (!room.open && monitor) {
      clearInterval(monitor);
      monitor = null;
      get('status').textContent = '';
    }
  };
  // No third-party request until the user explicitly opens the viewer.
  embed.onclick = () => {
    if (room.open || !watch.hidden) return;
    const frame = document.createElement('iframe');
    frame.title = 'Tygem web game room';
    frame.referrerPolicy = 'no-referrer';
    frame.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-modals');
    frame.src = 'http://web.tygem.com/';
    slot.replaceChildren(frame);
    get('blocked').hidden = true;
    get('status').textContent = '';
    watch.hidden = false;
    refresh();
    get('close').focus();
    watch.scrollIntoView({ block: 'start' });
  };
  get('close').onclick = () => {
    slot.replaceChildren();
    watch.hidden = true;
    refresh();
    embed.focus();
  };
  window.addEventListener('focus', refresh);
  button.onclick = () => {
    const ok = room.launch(window.open.bind(window));
    if (ok && !monitor) monitor = setInterval(refresh, 1500);
    get('blocked').hidden = ok;
    get('status').textContent = ok ? 'Switch to the Tygem tab if it stays in the background.' :
      'The browser blocked the new tab. Use the direct link below.';
    refresh();
  };

  setupRecords(root, { review, download, preferences });
  return refresh;
}

export function setupRecords(root, { review, download, preferences }) {
  const get = id => root.querySelector('#' + root.id + '-' + id);
  const input = get('file');
  const pick = get('choose');
  const drop = get('drop');
  const error = get('error');
  const preview = get('preview');
  const size = get('size');
  const list = get('list');
  let files = [], record, request = 0;
  function choose(items) {
    files = items.sort((a, b) => b.lastModified - a.lastModified);
    list.replaceChildren(...files.map((file, index) => new Option(file.name, String(index))));
    get('list-field').hidden = files.length < 2;
    load();
  }
  async function load() {
    const sequence = ++request;
    preview.hidden = true;
    record = null;
    const selected = files[list.selectedIndex];
    error.textContent = '';
    get('size-field').hidden = !/\.gib$/i.test(selected?.name);
    pick.textContent = 'Choose file';
    try {
      if (!selected) throw new Error('Choose a finished game file.');
      if (selected.size > 8 * 1024 * 1024) throw new Error('Choose a file smaller than 8 MB.');
      const { fallbackEncoding, standard, quick, speed } = preferences();
      const { roots, filename } = await readGameFile(selected, { fallbackEncoding, size: Number(size.value) });
      if (sequence !== request) return;
      if (roots.length !== 1) throw new Error('Use Studio → Open to import an SGF collection.');
      const game = new Game(roots[0]);
      const line = game.line();
      const node = line.at(-1);
      const position = game.position(node.id);
      if (!position.moveCount) throw new Error('This game has no moves to review.');
      analysisSegments(game, line);
      const props = game.root.props;
      const player = color => [props['P' + color]?.[0] || (color === 'B' ? 'Black' : 'White'),
        props[color + 'R']?.[0]].filter(Boolean).join(' ');
      get('players').textContent = player('B') + ' vs ' + player('W');
      get('summary').textContent = [props.DT?.[0], position.width + '×' + position.height,
        position.moveCount + ' moves', props.KM && 'Komi ' + analysisConfig(game).komi, +props.HA?.[0] > 1 && props.HA[0] + ' stones',
        props.RE?.[0] || 'No result recorded'].filter(Boolean).join(' · ');
      get('color').value = '';
      get('depth').value = speed;
      get('depth').options[0].textContent = 'Standard · ' + standard;
      get('depth').options[1].textContent = 'Quick · ' + quick;
      const canvas = get('board');
      drawBoard({ position, node, settings: { coordinates: false, moveNumbers: 'none' } },
        canvas.width, canvas.height, canvas.getContext('2d'));
      record = { sgf: serializeSgf(roots, { utf8: true }), filename };
      pick.textContent = 'Choose another file';
      preview.hidden = false;
    } catch (e) {
      if (sequence === request) error.textContent = e.message;
    }
  }
  pick.onclick = () => input.click();
  input.onchange = () => {
    if (input.files.length) choose([...input.files]);
    input.value = '';
  };
  size.onchange = load;
  list.onchange = load;
  root.ondragover = event => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    drop.classList.add('dragging');
  };
  root.ondragleave = event => {
    if (!root.contains(event.relatedTarget)) drop.classList.remove('dragging');
  };
  root.ondrop = event => {
    event.preventDefault();
    drop.classList.remove('dragging');
    choose([...event.dataTransfer.files]);
  };
  get('download').onclick = () => {
    if (record) download(record.sgf, 'application/x-go-sgf', record.filename);
  };
  get('review').onclick = () => {
    if (record) review(record.sgf, record.filename, get('color').value, get('depth').value);
  };
  return choose;
}
