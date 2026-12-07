import { fromGtp, writePoint } from './coordinates.mjs';
import { BLACK, colorCode, play } from './rules.mjs';
import { makeNode } from './sgf.mjs';
import { lead, percent } from './graph.mjs';
import { bestMoves, candidateLoss } from './review.mjs';

export function pvStones(pv, position, options) {
  let next = position;
  const shown = new Map();
  for (const [index, coord] of (pv ?? []).slice(0, 18).entries()) {
    const point = fromGtp(coord, position.width, position.height);
    const color = next.next;
    const outcome = play(next, point, color, options);
    if (outcome.error) break;
    next = outcome.position;
    for (const [prior, item] of shown) if (next.stones[prior] !== item.color) shown.delete(prior);
    if (point !== null && next.stones[point] === color) shown.set(point, { point, color, number: index + 1 });
  }
  return [...shown.values()];
}

export function pvBranch(pv, position, options) {
  let root;
  let tail;
  for (const coordinate of pv) {
    const point = fromGtp(coordinate, position.width, position.height);
    const outcome = play(position, point, position.next, options);
    if (outcome.error) return { error: 'Cannot explore ' + coordinate + '. ' + outcome.error + '.' };
    const node = makeNode({ [colorCode(position.next)]: [writePoint(point, position.width)] });
    if (tail) tail.children.push(node);
    else root = node;
    tail = node;
    position = outcome.position;
  }
  return root ? { root } : { error: 'No continuation is available.' };
}

export function candidatesFor(result, position, count) {
  const moves = bestMoves(result).filter(move => {
    const point = fromGtp(move.move, position.width, position.height);
    return point === null || (point >= 0 && !position.stones[point]);
  });
  return moves.slice(0, count).map((move, index) => {
    const point = fromGtp(move.move, position.width, position.height);
    const loss = candidateLoss(move, moves[0], position.next, 'scoreLead');
    const win = position.next === BLACK ? move.winrate : 1 - move.winrate;
    const visits = Number.isFinite(move.visits) ? move.visits >= 1000 ? (move.visits / 1000).toFixed(1) + 'k' : String(move.visits) : '—';
    return { ...move, point, loss, best: index === 0,
      fill: index === 0 ? '#2566a1' : loss >= 5 ? '#963e4c' : loss >= 2 ? '#945b32' : loss >= .75 ? '#786b36' : '#386b57',
      rate: percent(win), visits, score: lead(move.scoreLead),
    };
  });
}
