'use strict';

const { OnlineError } = require('./online-transport');

const letters = 'abcdefghijklmnopqrstuvwxyz';
const opposite = color => color === 'B' ? 'W' : 'B';
const phaseName = phase => ({ play: 'playing', 'stone removal': 'scoring', finished: 'finished' })[phase] ?? 'waiting';

function pointOf(x, y, width, height) {
  if (x === -1 && y === -1) return null;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= width || y < 0 || y >= height) {
    throw new OnlineError('OGS sent a move outside the board.', 502);
  }
  return y * width + x;
}

function coordinate(point, width) {
  return point == null ? '..' : letters[point % width] + letters[Math.floor(point / width)];
}

function decodePoints(packed, width, height) {
  if (typeof packed !== 'string' || packed.length % 2) return [];
  const points = [];
  for (let i = 0; i < packed.length; i += 2) {
    const x = letters.indexOf(packed[i]), y = letters.indexOf(packed[i + 1]);
    if (x >= 0 && x < width && y >= 0 && y < height) points.push(y * width + x);
  }
  return points;
}

function displayRank(rank, pro) {
  if (!Number.isFinite(rank)) return '';
  if (pro) return Math.max(1, Math.floor(rank) - 36) + 'p';
  return rank >= 30 ? (Math.floor(rank) - 29) + 'd' : Math.min(30, 30 - Math.floor(rank)) + 'k';
}

function player(data) {
  data ??= {};
  return { id: Number(data.id), name: String(data.username ?? ''), rank: displayRank(data.rank ?? data.ranking, data.professional ?? data.pro) };
}

function summary(data) {
  if (!Number.isSafeInteger(data?.id)) return null;
  return { id: data.id, title: data.name, black: player(data.black ?? data.players?.black),
    white: player(data.white ?? data.players?.white), width: data.width, height: data.height,
    moves: data.move_number, ranked: Boolean(data.ranked), phase: phaseName(data.ended ? 'finished' : data.phase) };
}

function outcome(data, game) {
  const whiteWon = data.winner === game.white.id || data.black_lost === true;
  const blackWon = data.winner === game.black.id || data.white_lost === true;
  if (data.annulled) return 'Void';
  let reason = data.outcome;
  if (typeof reason !== 'string') return '';
  if (/draw|jigo|^0$/i.test(reason)) return '0';
  if (!whiteWon && !blackWon) return /cancel|annul/i.test(reason) ? 'Void' : '?';
  const points = /^(\d+(?:\.\d+)?)\s*(?:points?)?$/i.exec(reason);
  reason = points?.[1] ?? (/resign/i.test(reason) ? 'R' : /time/i.test(reason) ? 'T' : 'F');
  return (whiteWon ? 'W+' : 'B+') + reason;
}

function clockData(clock, game) {
  if (!clock) return null;
  const now = Date.now();
  const current = clock.current_player === game.black.id ? 'B' : clock.current_player === game.white.id ? 'W' : null;
  const clocks = {};
  for (const [color, value] of [['B', clock.black_time], ['W', clock.white_time]]) {
    const seconds = typeof value === 'number' ? value / 1000 : value?.thinking_time;
    const expiration = current === color && Number.isFinite(clock.expiration) && !clock.pause ? clock.expiration : null;
    clocks[color] = {
      seconds: Number.isFinite(seconds) ? Math.max(0, seconds) : null,
      overtimeSeconds: value?.period_time_left ?? value?.period_time ?? value?.block_time_left,
      periods: value?.periods,
      movesLeft: value?.moves_left,
      expiration,
      periodSeconds: value?.period_time,
      mainExpiration: expiration && value?.periods && value?.period_time ? expiration - value.periods * value.period_time * 1000 : null,
      received: now,
    };
  }
  return clocks;
}

function fromGameData(data, user, revision = 1) {
  const { width, height } = data;
  if (![width, height].every(size => Number.isInteger(size) && size >= 2 && size <= 25)) {
    throw new OnlineError('OpenGo supports OGS boards from 2 to 25 lines.', 422);
  }
  const black = player(data.players?.black);
  const white = player(data.players?.white);
  const ownColor = !data.rengo && user?.id > 0 ? user.id === black.id ? 'B' : user.id === white.id ? 'W' : null : null;
  const game = {
    id: Number(data.game_id), title: String(data.game_name ?? ''), width, height, black, white,
    rules: String(data.rules ?? 'japanese'), handicap: Number(data.handicap) || 0, komi: Number(data.komi) || 0,
    ranked: Boolean(data.ranked), rengo: Boolean(data.rengo), ownColor, revision,
    phase: phaseName(data.phase), initialTurn: data.initial_player === 'white' ? 'W' : 'B',
    initial: { B: decodePoints(data.initial_state?.black, width, height), W: decodePoints(data.initial_state?.white, width, height) },
    moves: [], dead: decodePoints(data.removed, width, height), accepted: [], clocks: null,
    freeHandicap: Boolean(data.free_handicap_placement),
  };
  game.turn = game.initialTurn;
  for (const item of data.moves ?? []) addMove(game, item);
  game.clocks = clockData(data.clock, game);
  if (game.phase === 'finished') game.result = outcome(data, game);
  for (const key of ['black', 'white']) {
    if (data.players?.[key]?.accepted_stones === data.removed && data.removed !== undefined) game.accepted.push(key === 'black' ? 'B' : 'W');
  }
  return game;
}

function addMove(game, move) {
  const [x, y] = move;
  const point = pointOf(x, y, game.width, game.height);
  game.moves.push({ color: game.turn, point });
  const stillPlacing = game.freeHandicap && game.initial.B.length === 0 &&
    game.moves.length < game.handicap && game.turn === 'B';
  if (!stillPlacing) game.turn = opposite(game.turn);
}

module.exports = { addMove, clockData, coordinate, decodePoints, displayRank, fromGameData, outcome, phaseName, player, summary };
