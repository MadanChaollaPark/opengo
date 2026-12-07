const pointLetters = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
export const gtpLetters = 'ABCDEFGHJKLMNOPQRSTUVWXYZ';

export function boardSize(root) {
  const [width, height = width] = (root.props.SZ?.[0] || '19').split(':').map(Number);
  return {
    width: Number.isInteger(width) && width >= 1 && width <= 52 ? width : 19,
    height: Number.isInteger(height) && height >= 1 && height <= 52 ? height : 19,
  };
}

export function readPoint(value, width, height) {
  if (typeof value !== 'string' || value.length !== 2) return -1;
  const x = pointLetters.indexOf(value[0]);
  const y = pointLetters.indexOf(value[1]);
  return x >= 0 && x < width && y >= 0 && y < height ? y * width + x : -1;
}

export function readMove(value, width, height) {
  if (value === '' || (value === 'tt' && width <= 19 && height <= 19)) return null;
  return readPoint(value, width, height);
}

export function writePoint(point, width) {
  return point === null ? '' : pointLetters[point % width] + pointLetters[Math.floor(point / width)];
}

export function expandPoints(values = [], width, height) {
  const points = new Set();
  for (const value of values) {
    const [start, end] = value.split(':');
    const a = readPoint(start, width, height);
    if (a < 0) continue;
    if (end === undefined) {
      points.add(a);
      continue;
    }
    const b = readPoint(end, width, height);
    if (b < 0) continue;
    for (let y = Math.min(a / width | 0, b / width | 0); y <= Math.max(a / width | 0, b / width | 0); y++) {
      for (let x = Math.min(a % width, b % width); x <= Math.max(a % width, b % width); x++) points.add(y * width + x);
    }
  }
  return [...points];
}

export function columnLabel(x) {
  const base = gtpLetters.length;
  return x < base ? gtpLetters[x] : columnLabel(Math.floor(x / base) - 1) + gtpLetters[x % base];
}

export function toGtp(point, width, height) {
  return point === null ? 'pass' : columnLabel(point % width) + (height - Math.floor(point / width));
}

export function fromGtp(value, width, height) {
  if (value?.toLowerCase() === 'pass') return null;
  const match = /^([A-HJ-Z]+)(\d+)$/i.exec(value);
  if (!match) return -1;
  let column = 0;
  for (const letter of match[1].toUpperCase()) column = column * gtpLetters.length + gtpLetters.indexOf(letter) + 1;
  const y = height - Number(match[2]);
  return column <= width && y >= 0 && y < height ? y * width + column - 1 : -1;
}

export function starPoints(width, height) {
  const axis = size => size >= 7 ? [size >= 13 ? 3 : 2, size - (size >= 13 ? 4 : 3)] : [];
  const xs = axis(width);
  const ys = axis(height);
  const points = ys.flatMap(y => xs.map(x => y * width + x));
  if (width % 2 && height % 2 && width >= 7 && height >= 7) {
    const centerX = width >> 1;
    const centerY = height >> 1;
    points.push(centerY * width + centerX);
    if (width >= 13 && height >= 13) points.push(...ys.map(y => y * width + centerX), ...xs.map(x => centerY * width + x));
  }
  return points;
}

export function fixedHandicap(width, height, count) {
  const stars = starPoints(width, height);
  if (stars.length < 4 || count < 2 || count > 9) return [];
  const [tl, tr, bl, br, center, top, bottom, left, right] = stars;
  const placements = [tr, bl];
  if (count >= 3) placements.push(br);
  if (count >= 4) placements.push(tl);
  if (count >= 6) placements.push(left ?? ((height >> 1) * width + tl % width), right ?? ((height >> 1) * width + tr % width));
  if (count >= 8) placements.push(top ?? (tl - tl % width + (width >> 1)), bottom ?? (bl - bl % width + (width >> 1)));
  if ([5, 7, 9].includes(count)) placements.push(center);
  return (count > 4 && (!(width % 2) || !(height % 2) || width < 9 || height < 9)) || placements.some(p => p === undefined) || new Set(placements).size !== count ? [] : placements;
}
