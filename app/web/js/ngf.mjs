import { makeNode } from './sgf.mjs';
import { fixedHandicap, writePoint } from './coordinates.mjs';

// WBaduk / Cyberoro files use a fixed header. Chinese exports use GI lines.
// A paired letter coordinate starts at BB in the top left, not AA.
export function parseNgf(bytes, fallback) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch {
    const language = bytes[0] === 71 && bytes[1] === 73 ? 'gbk' : 'euc-kr';
    text = new TextDecoder(fallback || language).decode(bytes);
  }
  const lines = text.split(/\r\n?|\n/).map(line => line.trim());
  const gi = lines[0].startsWith('GI') && lines[1]?.startsWith('GI');
  const head = gi ? lines.slice(0, 11).map(s => s.slice(2)) : lines;
  const size = Number(head[gi ? 6 : 1]);
  const handicap = Number(head[gi ? 7 : 5]);
  const komi = Number(head[gi ? 9 : 7]);
  if (![9,13,19].includes(size) || !Number.isInteger(handicap) || handicap < 0 || handicap > 9 || !Number.isFinite(komi)) {
    throw new Error('Invalid WBaduk NGF header.');
  }
  const props = { FF: ['4'], GM: ['1'], CA: ['UTF-8'], SZ: [String(size)], RU: ['Korean'], SO: ['WBaduk'],
    KM: [String(!handicap && Number.isInteger(komi) ? komi + 0.5 : komi)] };
  if (handicap >= 2) {
    const points = fixedHandicap(size, size, handicap);
    if (handicap === 3) points[2] = fixedHandicap(size, size, 4)[3];
    props.HA = [String(handicap)];
    props.AB = points.map(p => writePoint(p, size));
    props.PL = ['W'];
  }
  for (const [index, color] of [[gi ? 1 : 2, 'W'], [gi ? 2 : 3, 'B']]) {
    const value = head[index]?.trim();
    if (!value) continue;
    const [name, ...extra] = value.split(/\s+/);
    props['P' + color] = [name];
    if (extra.length) props[color + 'R'] = [extra.at(-1).replace(/\*$/, '')];
  }
  const date = head[gi ? 5 : 8]?.match(/^(\d{4})-?(\d{1,2})-?(\d{1,2})/);
  if (date) props.DT = [date.slice(1).map(n => n.padStart(2,'0')).join('-')];
  if (!gi) {
    const result = (head[10] || '').toLowerCase();
    const winner = /black win|white los|흑승|흑 불계/.test(result) ? 'B' :
      /white win|black los|백승|백 불계/.test(result) ? 'W' : '';
    const by = /resign|불계/.test(result) ? 'R' : /time|시간/.test(result) ? 'T' : result.match(/\d+(?:\.\d+)?/)?.[0];
    if (winner && by) props.RE = [winner + '+' + by];
  }
  const root = makeNode(props);
  let node = root, count = 0;
  for (const line of lines.slice(gi ? 11 : 8)) {
    if (!line.startsWith('PM')) continue;
    const match = line.match(/^PM..([BW])([A-Z])([A-Z])/);
    if (!match || ++count > 4096) throw new Error('Invalid WBaduk move.');
    const [, color, a, b] = match;
    const x = a.charCodeAt(0) - 66, y = b.charCodeAt(0) - 66;
    const pass = a === 'A' && b === 'A';
    if (!pass && (Math.min(x,y) < 0 || Math.max(x,y) >= size)) throw new Error('WBaduk move outside the board.');
    const move = makeNode({ [color]: [pass ? '' : writePoint(y * size + x, size)] });
    node.children.push(move);
    node = move;
  }
  if (!count || +head[gi ? 10 : 11] > count) throw new Error('Missing moves in this WBaduk record.');
  return root;
}
