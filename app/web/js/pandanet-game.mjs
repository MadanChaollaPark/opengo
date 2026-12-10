import { fixedHandicap, fromGtp, writePoint } from './coordinates.mjs';
import { applySetup, BLACK, WHITE, emptyPosition, groupAt, play } from './rules.mjs';
import { makeNode, serializeSgf } from './sgf.mjs';

export function pandanetRecord(game) {
  if (!game) return null;
  const { size, moves } = game;
  const handicap = moves[0]?.handicap ?? game.handicap;
  const setup = fixedHandicap(size, size, handicap);
  const props = { FF: ['4'], GM: ['1'], SZ: [String(size)], RU: ['Japanese'],
    GN: [`${game.black} vs. ${game.white} · Pandanet`],
    PB: [game.teams?.B.join(' / ') ?? game.black], PW: [game.teams?.W.join(' / ') ?? game.white], KM: [String(game.komi)] };
  if (game.blackRank) props.BR = [game.blackRank];
  if (game.whiteRank) props.WR = [game.whiteRank];
  if (game.result) props.RE = [game.result];
  if (setup.length) {
    props.HA = [String(handicap)];
    props.AB = setup.map(point => writePoint(point, size));
    props.PL = ['W'];
  }

  const root = makeNode(props);
  let node = root;
  let position = setup.length ? applySetup(emptyPosition(size, size), props) : emptyPosition(size, size);
  for (const move of moves) {
    if (move.handicap) continue;
    const point = fromGtp(move.value, size, size);
    if (point === -1) throw new Error('Pandanet sent a move outside the board.');
    const next = play(position, point, move.color === 'B' ? BLACK : WHITE, { replay: true });
    if (next.error) throw new Error(next.error);
    position = next.position;
    const child = makeNode({ [move.color]: [writePoint(point, size)] });
    node.children.push(child);
    node = child;
  }

  const dead = new Set();
  for (const value of game.dead ?? []) {
    const point = fromGtp(value, size, size);
    if (point === -1) continue;
    for (const stone of groupAt(position.stones, point, size, size).stones) dead.add(stone);
  }
  return { root, position, dead };
}

export function completedPandanetSgf(game) {
  if (game?.phase !== 'finished' || !game.completeHistory) return null;
  return serializeSgf([pandanetRecord(game).root], { utf8: true });
}

export function resultsPercent(player) {
  if (!Number.isInteger(player?.wins) || !Number.isInteger(player?.losses)) return '—';
  const total = player?.wins + player?.losses;
  return total > 0 ? (100 * player.wins / total).toFixed(1) + '%' : '—';
}
