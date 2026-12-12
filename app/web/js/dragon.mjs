import { api } from './engine.mjs';
import { element, dialog } from './ui.mjs';
import { dragonBoard, dragonId } from './dragon-record.mjs';
import { boardGeometry, bindBoardPointer, canvasSurface, drawBoard } from './board.mjs';
import { toGtp, fromGtp } from './coordinates.mjs';
import { play, gameRules, ruleOptions } from './rules.mjs';

export function setupDragon(root, review) {
  const get = id => root.querySelector('#dgs-' + id);
  const canvas = get('board');
  const message = get('message');
  const error = get('error');
  const list = get('games');
  const login = get('login');
  let busy = false, initialized = false, current;
  function showUser(name) {
    login.hidden = !!name;
    get('account').hidden = !name;
    get('name').textContent = name || '';
    if (!name) list.replaceChildren();
  }
  function clearBoard() {
    current = null;
    get('record').hidden = true;
    get('move').value = '';
  }
  function draw() {
    if (!current || !canvas.clientWidth) return;
    const { position, node } = current;
    const width = canvas.clientWidth;
    const ctx = canvasSurface(canvas, width, width);
    const point = fromGtp(get('move').value.trim(), position.width, position.height);
    drawBoard({ position, node, settings: { coordinates: true, moveNumbers: 'none' },
      pending: point >= 0 && point != null ? point : null }, width, width, ctx);
  }
  new ResizeObserver(draw).observe(canvas);
  bindBoardPointer(canvas, () => current?.canMove ? boardGeometry(current.position.width,
    current.position.height, canvas.clientWidth, canvas.clientWidth, true) : null, () => {}, point => {
    if (!current?.canMove || point === null || busy) return;
    get('move').value = toGtp(point, current.position.width, current.position.height);
    draw();
  });
  get('move').oninput = draw;
  function showBoard(data) {
    const state = dragonBoard(data);
    const { game, position, finished, canMove } = state;
    const p = game.root.props;
    current = { ...state, data };
    get('title').textContent = '#' + data.id + ' · ' + (p.PB?.[0] || 'Black') + ' vs ' + (p.PW?.[0] || 'White');
    get('details').textContent = [position.width + '×' + position.height, position.moveCount + ' moves',
      p.RE?.[0] || data.status || 'In progress'].join(' · ');
    get('site').href = 'https://www.dragongoserver.net/game.php?gid=' + data.id;
    get('record').hidden = false;
    get('review').hidden = !finished;
    get('play').hidden = !canMove;
    canvas.toggleAttribute('data-interactive', !!canMove);
    message.textContent = finished ? 'Finished game ready for review.' : canMove ?
      'Your turn. Choose an intersection or type a coordinate.' : 'Use the official site for setup, scoring or other game actions.';
    draw();
  }
  function showList(data) {
    list.replaceChildren();
    get('view').value = data.view;
    if (!data.games.length) list.textContent = 'No games in this list.';
    for (const g of data.games) {
      const title = '#' + g.id + ' · ' + (g.black || 'Black') + ' vs ' + (g.white || 'White');
      const button = element('button', { type: 'button' }, title);
      button.append(element('small', {}, [g.mine ? 'Your turn' : g.status, g.moves + ' moves', g.clock, g.score].filter(Boolean).join(' · ')));
      button.onclick = () => run({ action: 'open', id: g.id });
      list.append(button);
    }
    if (data.more) list.append(element('p', {}, 'More games are available on DGS.'));
  }
  async function run(body) {
    if (busy) return;
    busy = true;
    error.textContent = '';
    const action = body.action;
    if (['open','logout','login','move'].includes(action)) clearBoard();
    message.textContent = 'Contacting DGS…';
    root.setAttribute('aria-busy', 'true');
    const controls = [...root.querySelectorAll('input, button, select')];
    for (const control of controls) control.disabled = true;
    try {
      const result = await api('dragon', { method: 'POST', body });
      initialized = true;
      showUser(result.name);
      message.textContent = result.name ? 'Connected to DGS.' : 'Open a public game or sign in to see your turns.';
      if (result.games) showList(result);
      if (result.sgf) showBoard(result);
      if (result.sent) {
        list.replaceChildren();
        message.textContent = 'Move submitted. Refresh your games to see the current status.';
      }
    } catch (e) {
      if (e.status === 401 || action === 'logout') { showUser(''); clearBoard(); }
      message.textContent = '';
      error.textContent = action === 'move' ? 'Move not confirmed. Check the game on DGS before trying again. ' + e.message : e.message;
    } finally {
      for (const control of controls) control.disabled = false;
      busy = false;
      root.removeAttribute('aria-busy');
    }
  }
  login.onsubmit = event => {
    event.preventDefault();
    const password = get('password').value;
    get('password').value = '';
    run({ action: 'login', username: get('user').value, password });
  };
  get('logout').onclick = () => run({ action: 'logout' });
  get('refresh').onclick = get('view').onchange = () => run({ action: 'list', view: get('view').value });
  get('find').onsubmit = event => {
    event.preventDefault();
    try { run({ action: 'open', id: dragonId(get('id').value) }); }
    catch (e) { error.textContent = e.message; }
  };
  get('review').onclick = () => {
    if (current?.finished) review(current.data.sgf, 'DGS-' + current.data.id + '.sgf');
  };
  get('play').onsubmit = event => {
    event.preventDefault();
    if (!current?.canMove || busy) return;
    const { position, data, game } = current;
    const move = get('move').value.trim().toUpperCase();
    const point = fromGtp(move, position.width, position.height);
    if (move !== 'PASS' && (point == null || point < 0 || !play(position, point, position.next,
      ruleOptions(gameRules(game.root.props.RU?.[0]))).position)) {
      error.textContent = 'Choose a legal move on this board, or type pass.';
      return;
    }
    const label = (data.turn.color === 'B' ? 'Black' : 'White') + ' · ' + move;
    dialog('Play ' + label + '?', [element('p', {}, 'This sends your move to DGS game #' + data.id + '.')], 'Send move',
      () => { if (data === current?.data) run({ action: 'move', id: data.id, nonce: data.turn.nonce, move }); });
  };
  return () => { if (!initialized) run({ action: 'status' }); };
}
