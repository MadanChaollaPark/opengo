import { bindBoardPointer, boardGeometry, canvasSurface, drawBoard, placementPreview } from './board.mjs';
import { writePoint } from './coordinates.mjs';
import { applySetup, BLACK, WHITE, emptyPosition, groupAt, play, ruleOptions, gameRules } from './rules.mjs';
import { makeNode, serializeSgf } from './sgf.mjs';

const settings = { coordinates: true, forceCoordinates: true, moveNumbers: 'none' };

export function gameRecord(game) {
  const { width, height, initial, moves } = game;
  const props = { FF: ['4'], GM: ['1'], SZ: [width === height ? String(width) : width + ':' + height],
    GN: [game.title || game.black.name + ' vs. ' + game.white.name], PB: [game.black.name],
    PW: [game.white.name], KM: [String(game.komi)], RU: [game.rules] };
  if (game.black.rank) props.BR = [game.black.rank];
  if (game.white.rank) props.WR = [game.white.rank];
  if (game.handicap) props.HA = [String(game.handicap)];
  if (game.result) props.RE = [game.result];
  if (game.initialTurn === 'W') props.PL = ['W'];
  if (initial.B.length) props.AB = initial.B.map(point => writePoint(point, width));
  if (initial.W.length) props.AW = initial.W.map(point => writePoint(point, width));

  const root = makeNode(props);
  let node = root;
  let position = applySetup(emptyPosition(width, height), props);
  for (const { color, point } of moves) {
    const result = play(position, point, color === 'B' ? BLACK : WHITE, { replay: true });
    if (!result.position) throw new Error('The server sent an invalid move.');
    position = result.position;
    const next = makeNode({ [color]: [writePoint(point, width)] });
    node.children.push(next);
    node = next;
  }
  return { root, position };
}

export function onlineSgf(game) {
  return serializeSgf([gameRecord(game).root], { utf8: true });
}

export class OnlineBoard {
  constructor(canvas, onAction, onError) {
    this.canvas = canvas;
    this.onAction = onAction;
    this.onError = onError;
    this.resizer = new ResizeObserver(() => this.paint());
    this.resizer.observe(canvas);
    bindBoardPointer(canvas, () => this.geometry, point => {
      if (point === this.hoverPoint && (point == null || this.cursor == null)) return;
      this.hoverPoint = point;
      if (point != null) this.cursor = null;
      if (this.interactive) this.paint();
    }, point => this.usePoint(point));
    canvas.addEventListener('keydown', event => this.key(event));
    canvas.addEventListener('blur', () => { this.cursor = null; this.paint(); });
  }

  view(game, interactive) {
    const interactionChanged = this.interactive !== interactive;
    if (this.game?.id !== game?.id) this.cursor = this.hoverPoint = null;
    this.interactive = interactive;
    this.game = game;
    this.canvas.toggleAttribute('data-interactive', interactive);
    const key = game ? [game.id, game.revision, game.phase].join(':') : '';
    const positionChanged = this.key !== key;
    if (positionChanged) {
      this.key = key;
      this.record = game ? gameRecord(game) : null;
    }
    if (positionChanged || interactionChanged) this.paint();
  }

  paint() {
    if (!this.record) return;
    const { canvas, game } = this;
    const { width, height } = canvas.getBoundingClientRect();
    if (!width || !height) return;
    const { position } = this.record;
    const dead = new Set(game.dead ?? []);
    const node = { props: { MA: [...dead].filter(point => !position.stones[point]).map(point => writePoint(point, game.width)) } };
    this.geometry = boardGeometry(game.width, game.height, width, height, true);
    const color = game.turn === 'W' ? WHITE : BLACK;
    const hover = this.interactive && game.phase === 'playing'
      ? placementPreview(position, this.cursor ?? this.hoverPoint, color, ruleOptions(gameRules(game.rules))) : undefined;
    drawBoard({ position, settings, node, dead, hover, cursor: this.cursor }, width, height, canvasSurface(canvas, width, height));
  }

  usePoint(point) {
    if (!this.interactive || !this.record || point == null) return;
    const { position } = this.record;
    const game = this.game;
    if (game.phase === 'scoring') {
      const stones = groupAt(position.stones, point, position.width, position.height).stones;
      this.onAction('mark', { point, stones: stones.length ? stones : [point] });
      return;
    }
    const color = game.turn === 'W' ? WHITE : BLACK;
    const result = play(position, point, color, ruleOptions(gameRules(game.rules)));
    if (result.error) this.onError(result.error);
    else {
      this.cursor = null;
      this.onAction('move', { point });
    }
  }

  key(event) {
    if (!this.interactive || !this.record) return;
    if (event.key === 'Enter' && this.cursor != null) {
      event.preventDefault();
      this.usePoint(this.cursor);
      return;
    }
    const offsets = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };
    const delta = offsets[event.key];
    if (!delta && event.key !== 'Escape') return;
    event.preventDefault();
    if (!delta) this.cursor = null;
    else {
      const { width, height, last } = this.record.position;
      const point = this.cursor ?? last ?? ((height >> 1) * width + (width >> 1));
      const x = Math.min(width - 1, Math.max(0, point % width + delta[0]));
      const y = Math.min(height - 1, Math.max(0, Math.floor(point / width) + delta[1]));
      this.cursor = y * width + x;
      this.canvas.setAttribute('aria-label', `Go board, column ${x + 1}, row ${height - y}`);
    }
    this.paint();
  }
}

export function clockLabel(clock, now = Date.now()) {
  if (!clock || clock.seconds == null) return '';
  const delay = Math.max(0, (clock.startsAt ?? now) - now) / 1000;
  const remaining = clock.countUp ? clock.seconds + Math.max(0, now - clock.startsAt) / 1000
    : clock.expiration ? (clock.expiration - now) / 1000 - delay : clock.seconds;
  let value = remaining;
  let periods = clock.periods;
  if (clock.mainExpiration) {
    const main = (clock.mainExpiration - now) / 1000;
    if (main > 0) value = main;
    else if (remaining > 0) {
      periods = Math.ceil(remaining / clock.periodSeconds);
      value = remaining - (periods - 1) * clock.periodSeconds;
    }
  } else if (!clock.expiration && value <= 0) value = clock.overtimeSeconds ?? value;
  const seconds = Math.max(0, clock.countUp ? Math.floor(value) : Math.ceil(value));
  const time = Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
  if (delay) return `${time} · ${Math.ceil(delay)}s delay`;
  return time + (clock.movesLeft ? ' · ' + clock.movesLeft + ' stones' : periods ? ' · ' + periods + ' periods' : '');
}
