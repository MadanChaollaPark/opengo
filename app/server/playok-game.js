'use strict';

const colors = ['B', 'W'];
const WIRE_WIDTH = 19;
const PASS = 400;
const CLOCK_FIELD = 2;
const CLOCK_TICK_MS = 200;

function decodeMoves(words, size) {
  const moves = [];
  for (const word of words) {
    if (!Number.isInteger(word) || word < 0 || (word & 2)) continue;
    const point = word >> 2;
    const color = colors[word & 1];
    if (point === PASS) {
      moves.push({ color, point: null });
    } else if (point % WIRE_WIDTH < size && Math.floor(point / WIRE_WIDTH) < size) {
      moves.push({ color, point: Math.floor(point / WIRE_WIDTH) * size + point % WIRE_WIDTH });
    }
  }
  return moves;
}

function wirePoint(point, size) {
  return Math.floor(point / size) * WIRE_WIDTH + point % size;
}

function playokTable(numbers, strings) {
  const [id, flags, blackSeat, whiteSeat] = numbers;
  const [settings = '', black = '', white = ''] = strings;
  return {
    id, flags, settings, black: black.split('/')[0], white: white.split('/')[0],
    size: Number(/,\s*(19|13|9)\b/.exec(settings)?.[1]) || 19,
    running: Boolean(flags & 1),
    blackSeat: Boolean(blackSeat), whiteSeat: Boolean(whiteSeat),
  };
}

function readPlayokState(i, size, now = Date.now()) {
  const end = 3 + i[2];
  if (!Number.isInteger(end) || end < 5 || end >= i.length) return null;
  const turn = colors[i[3]] ?? null;
  const resultCode = i[4];
  // This code identifies the winning seat. The SGF supplies the margin or finish reason.
  const result = resultCode === 9 ? '0' : null;
  const winner = ({ 0: 'B', 1: 'W', '-1': 'W', '-2': 'B' })[resultCode] ?? null;
  const finished = resultCode !== 8;
  const clocks = {};
  const dead = [];
  let phase = 'playing';
  let activeClock;
  let confirmScore = false;
  for (let start = 5; start < end;) {
    const opcode = i[start];
    if (opcode === 1 || opcode === 2) {
      const span = opcode === 1 ? 3 : 4;
      if (start + span > end) break;
      const ticks = i[start + 1];
      const clockState = i[start + 2];
      // Other negative states time a table status message, not the current player.
      if (clockState >= -1 && Number.isInteger(ticks)) {
        const seconds = (ticks & 0xffff) * CLOCK_TICK_MS / 1000;
        const delay = opcode === 2 ? Math.max(0, i[start + 3]) * CLOCK_TICK_MS : 0;
        const countUp = clockState === 1;
        const startsAt = now + delay;
        activeClock = {
          seconds,
          expiration: countUp ? null : startsAt + seconds * 1000,
          ...(delay || countUp ? { startsAt, countUp } : {}),
        };
      }
      start += span;
    } else if (opcode === 3 || opcode === 4) {
      start += 2;
    } else if (opcode === 5) {
      if (start + 3 > end) break;
      if (i[start + 1] === 1 || i[start + 1] === 2) phase = 'scoring';
      confirmScore = i[start + 1] === 2;
      start += 3 + i[start + 2];
    } else if (opcode === 6) {
      const count = i[start + 1];
      if (!Number.isInteger(count) || start + 2 + count > end) break;
      for (let y = 0; y * 2 + 1 < count && y < size; y++) {
        const mask = i[start + 2 + 2 * y] + 32768 * i[start + 3 + 2 * y];
        for (let x = 0; x < size; x++) if (mask & (1 << x)) dead.push(y * size + x);
      }
      start += count + 2;
    } else if (opcode === 7) {
      start += 3;
    } else break;
  }
  // One list of field types is followed by one row of values for each player.
  const fieldCount = i[end];
  const values = end + 1 + fieldCount;
  if (Number.isInteger(fieldCount) && fieldCount > 0 && values <= i.length) {
    const clockColumn = i.slice(end + 1, values).indexOf(CLOCK_FIELD);
    if (clockColumn !== -1) {
      for (const [row, color] of colors.entries()) {
        if (values + (row + 1) * fieldCount > i.length) break;
        const seconds = i[values + row * fieldCount + clockColumn];
        if (Number.isInteger(seconds) && seconds >= 0) clocks[color] = { seconds, expiration: null };
      }
    }
  }
  if (turn && activeClock && !finished && phase === 'playing') clocks[turn] = activeClock;
  return { turn, result, winner, finished, phase, dead, clocks, tick: now, confirmScore };
}

module.exports = { decodeMoves, playokTable, readPlayokState, wirePoint, PASS };
