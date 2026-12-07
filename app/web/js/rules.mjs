import { expandPoints, readMove } from './coordinates.mjs';

export const BLACK = 1;
export const WHITE = 2;
export const colorCode = color => color === BLACK ? 'B' : 'W';
export const opposite = color => 3 - color;
export const colorName = color => color === BLACK ? 'Black' : 'White';

export function gameRules(value) {
  const text = (value ?? '').toLowerCase();
  if (/new.?zealand|^nz$/.test(text)) return 'new-zealand';
  if (/tromp|^tt$/.test(text)) return 'tromp-taylor';
  if (/chi|^cn$/.test(text)) return 'chinese';
  if (/korea/.test(text)) return 'korean';
  if (/aga|american/.test(text)) return 'aga';
  return 'japanese';
}

export function ruleOptions(rules, positionalSuperko = false) {
  return {
    suicide: rules === 'new-zealand' || rules === 'tromp-taylor',
    superko: positionalSuperko || rules === 'tromp-taylor' ? 'positional' :
      ['aga', 'new-zealand'].includes(rules) ? 'situational' : null,
  };
}

export function neighbors(point, width, height) {
  const adjacent = [];
  const x = point % width;
  if (x > 0) adjacent.push(point - 1);
  if (x < width - 1) adjacent.push(point + 1);
  if (point >= width) adjacent.push(point - width);
  if (point < width * (height - 1)) adjacent.push(point + width);
  return adjacent;
}

export function groupAt(stones, point, width, height) {
  const color = stones[point];
  if (!color) return { stones: [], liberties: new Set() };
  const visited = new Set([point]);
  const group = [point];
  const liberties = new Set();
  for (const member of group) {
    for (const next of neighbors(member, width, height)) {
      if (!stones[next]) liberties.add(next);
      else if (stones[next] === color && !visited.has(next)) {
        visited.add(next);
        group.push(next);
      }
    }
  }
  return { stones: group, liberties };
}

const hash = stones => String.fromCharCode(...stones);

function withHistory(position, prev = position.history ?? null) {
  return { ...position, history: { hash: hash(position.stones), next: position.next, prev } };
}

export function emptyPosition(width, height, next = BLACK) {
  return withHistory({
    width, height, stones: new Uint8Array(width * height), numbers: new Int32Array(width * height),
    placed: new Uint32Array(width * height),
    next, captures: [0, 0, 0], ko: null, moveCount: 0, moveNumber: 0, last: null, pass: false,
  });
}

export function play(position, point, color = position.next, options = {}) {
  const { width, height } = position;
  const result = {
    ...position, next: opposite(color), ko: null, last: point, pass: point === null,
    moveCount: position.moveCount + 1, moveNumber: options.moveNumber ?? position.moveNumber + 1,
  };
  if (point === null) return { position: withHistory(result) };
  if (!Number.isInteger(point) || point < 0 || point >= position.stones.length) return { error: 'Point is outside the board' };
  if (!options.replay && position.stones[point]) return { error: 'Intersection is occupied' };
  if (!options.replay && position.ko?.point === point && position.ko.color === color) return { error: 'Ko: play elsewhere first' };
  const stones = position.stones.slice();
  const numbers = position.numbers.slice();
  const placed = position.placed.slice();
  const captures = [...position.captures];
  result.stones = stones;
  result.numbers = numbers;
  result.placed = placed;
  result.captures = captures;
  stones[point] = color;
  numbers[point] = result.moveNumber;
  placed[point] = result.moveCount;
  const captured = [];
  for (const adjacent of neighbors(point, width, height)) {
    if (stones[adjacent] !== opposite(color)) continue;
    const group = groupAt(stones, adjacent, width, height);
    if (group.liberties.size) continue;
    captured.push(...group.stones);
    for (const member of group.stones) {
      stones[member] = 0;
      numbers[member] = 0;
      placed[member] = 0;
    }
  }
  captures[color] += captured.length;
  const own = groupAt(stones, point, width, height);
  if (!own.liberties.size) {
    if (!options.replay && (!options.suicide || own.stones.length === 1)) {
      return { error: own.stones.length === 1 ? 'Single-stone suicide is forbidden' : 'Suicide is forbidden under these rules' };
    }
    captures[opposite(color)] += own.stones.length;
    for (const member of own.stones) {
      stones[member] = 0;
      numbers[member] = 0;
      placed[member] = 0;
    }
  } else if (captured.length === 1 && own.stones.length === 1 && own.liberties.size === 1) {
    result.ko = { point: captured[0], color: opposite(color) };
  }
  const nextPosition = withHistory(result);
  if (options.superko && !options.replay) {
    for (let entry = position.history; entry; entry = entry.prev) {
      if (entry.hash === nextPosition.history.hash && (options.superko === 'positional' || entry.next === result.next)) {
        return { error: 'Superko: this position already occurred' };
      }
    }
  }
  return { position: nextPosition };
}

export function hasSetup(props) {
  return ['AB', 'AW', 'AE', 'PL'].some(key => Object.hasOwn(props, key));
}

export function moveOf(node, width, height) {
  const color = Object.hasOwn(node.props, 'B') ? BLACK : Object.hasOwn(node.props, 'W') ? WHITE : 0;
  if (!color) return null;
  return { color, point: readMove(node.props[colorCode(color)][0], width, height) };
}

export function nextMoveNumber(node, previous) {
  const number = Number(node.props.MN?.[0]);
  return Number.isSafeInteger(number) ? number : previous + 1;
}

export function applySetup(position, props) {
  if (!hasSetup(props)) return position;
  const stones = position.stones.slice();
  const numbers = position.numbers.slice();
  const placed = position.placed.slice();
  for (const [key, color] of [['AB', BLACK], ['AW', WHITE], ['AE', 0]]) {
    for (const point of expandPoints(props[key], position.width, position.height)) {
      stones[point] = color;
      numbers[point] = 0;
      placed[point] = 0;
    }
  }
  const next = props.PL?.[0] === 'W' ? WHITE : props.PL?.[0] === 'B' ? BLACK : position.next;
  return withHistory({ ...position, stones, numbers, placed, next, ko: null, last: null, pass: false }, null);
}

export function applyNode(position, node) {
  const props = node.props;
  const setup = applySetup(position, props);
  const move = moveOf(node, setup.width, setup.height);
  if (!move || move.point === -1) return setup;
  return play(setup, move.point, move.color, { replay: true, moveNumber: nextMoveNumber(node, setup.moveNumber) }).position;
}
