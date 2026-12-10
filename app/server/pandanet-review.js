'use strict';

function startReview(id, size, participant) {
  return {
    id, size, participant, controller: participant, cursor: 1, revision: 1, closed: false,
    nodes: new Map([[1, { id: 1, parent: null }]]), initial: { B: [], W: [] },
  };
}

function applyReviewLine(review, line) {
  const [event, id, ...args] = line.trim().split(/\s+/);
  if (Number(id) !== review.id) return;
  const color = value => ({ 1: 'B', 2: 'W' })[value];
  const point = (x, y) => x >= 1 && y >= 1 && x <= review.size && y <= review.size
    ? (y - 1) * review.size + x - 1 : null;
  switch (event) {
    case 'BOARDSIZE': {
      const size = Number(args[0]);
      if ([9, 13, 19].includes(size)) review.size = size;
      break;
    }
    case 'NODE': {
      const [index, wireColor, x, y] = args.map(Number);
      if (!Number.isSafeInteger(index) || index < 1 || !Number.isInteger(x) || !Number.isInteger(y)) return;
      const move = point(x, y);
      if (!review.nodes.has(index)) {
        if (!color(wireColor) || (move == null && (x !== 20 || y !== 20))) return;
        review.nodes.set(index, { id: index, parent: review.cursor, color: color(wireColor), point: move });
      }
      review.cursor = index;
      break;
    }
    case 'DELETENODE': {
      const index = Number(args[0]);
      const node = review.nodes.get(index);
      if (!node?.parent) return;
      if (index === review.cursor) review.cursor = node.parent;
      review.nodes.delete(index);
      break;
    }
    case 'STONE': {
      const [seat, x, y] = args.map(Number);
      const start = point(x, y);
      if (review.cursor !== 1 || !color(seat) || start == null) return;
      review.initial[color(seat)] = [...new Set([...review.initial[color(seat)], start])];
      break;
    }
    case 'DELSTONE': {
      const start = point(...args.map(Number));
      if (review.cursor !== 1 || start == null) return;
      for (const side of ['B', 'W']) review.initial[side] = review.initial[side].filter(mark => mark !== start);
      break;
    }
    case 'CONTROL':
      review.controller = args[0] ?? '';
      break;
    case 'GOODBYE':
      review.closed = true;
      break;
    default:
      return;
  }
  review.revision++;
}

function reviewSnapshot(review, player) {
  if (!review) return null;
  const moves = [];
  let node = review.nodes.get(review.cursor);
  for (let i = 0; node?.parent != null && i < review.nodes.size; i++) {
    moves.push({ color: node.color, point: node.point });
    node = review.nodes.get(node.parent);
  }
  moves.reverse();
  const turn = moves.at(-1)?.color === 'B' ? 'W' : 'B';
  const controls = !review.closed && review.controller?.toLowerCase() === player?.toLowerCase();
  const branches = [...review.nodes.values()]
    .filter(branch => branch.parent === review.cursor || branch.id === review.nodes.get(review.cursor)?.parent)
    .map(branch => ({ id: branch.id, back: branch.id === review.nodes.get(review.cursor)?.parent }));
  return {
    id: review.id, title: 'Pandanet review #' + review.id, revision: review.revision, cursor: review.cursor,
    width: review.size, height: review.size, phase: review.closed ? 'finished' : 'playing',
    controller: review.controller, ownColor: controls ? turn : null, black: { name: 'Black' }, white: { name: 'White' },
    komi: 6.5, rules: 'Japanese', initialTurn: moves[0]?.color ?? 'B',
    initial: review.initial, moves, turn, branches,
  };
}

module.exports = { startReview, applyReviewLine, reviewSnapshot };
