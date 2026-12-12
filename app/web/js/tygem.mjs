import { parseNgf } from './ngf.mjs';
import { fixedHandicap, writePoint } from './coordinates.mjs';
import { makeNode, parseSgfBytes } from './sgf.mjs';

function decodeGib(bytes, fallback) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch {
    // Older GIB files have no charset. The server region is usually ASCII.
    const header = new TextDecoder('windows-1252').decode(bytes.subarray(0, 4096));
    const encoding = fallback || (/GIBOKIND=China/i.test(header) ? 'gbk' : 'euc-kr');
    return new TextDecoder(encoding).decode(bytes);
  }
}

function metadata(tags, handicap, size) {
  const props = { FF: ['4'], GM: ['1'], CA: ['UTF-8'], SZ: [String(size)], SO: ['Tygem'], RU: ['Korean'] };
  for (const [side, color] of [['BLACK', 'B'], ['WHITE', 'W']]) {
    const name = tags['GAME' + side + 'NAME'];
    if (!name) continue;
    const rank = name.match(/\s*\(([^()]+)\)$/);
    props['P' + color] = [rank?.index ? name.slice(0, rank.index) : name];
    if (rank?.index) props[color + 'R'] = [rank[1]];
  }
  const info = tags.GAMEINFOMAIN || '';
  const tag = tags.GAMETAG || '';
  const date = tags.GAMEDATE?.match(/^(\d{4})-\s*(\d\d?)-\s*(\d\d?)/) ?? tag.match(/C(\d{4}):(\d\d):(\d\d)/);
  if (date) props.DT = [date.slice(1).map(n => n.padStart(2, '0')).join('-')];
  const komi = info.match(/\bGONGJE:(-?\d+)/)?.[1] ?? tags.GAMEGONGJE ?? tag.match(/\bG(-?\d+)\b/)?.[1];
  if (komi != null && !/^-?\d{1,5}$/.test(komi)) throw new Error('Invalid Tygem komi.');
  props.KM = [String(komi == null ? (handicap ? 0 : 6.5) : Number(komi) / 10)];
  const outcome = info.match(/\bGRLT:(\d+)/)?.[1] ?? tag.match(/\bW(\d+)\b/)?.[1];
  const margin = info.match(/\bZIPSU:(\d+)/)?.[1] ?? tags.GAMEZIPSU ?? tag.match(/\bZ(\d+)\b/)?.[1];
  const result = { 3: 'B+R', 4: 'W+R', 7: 'B+T', 8: 'W+T' }[outcome];
  if (result) props.RE = [result];
  else if ((outcome === '0' || outcome === '1') && /^\d{1,5}$/.test(margin)) {
    props.RE = [Number(margin) ? (outcome === '0' ? 'B+' : 'W+') + Number(margin) / 10 : '0'];
  }
  if (handicap >= 2) {
    const points = fixedHandicap(size, size, handicap);
    // In a three-stone Tygem game the third stone is in the upper left.
    if (handicap === 3) points[2] = fixedHandicap(size, size, 4)[3];
    props.HA = [String(handicap)];
    props.AB = points.map(point => writePoint(point, size));
    props.PL = ['W'];
  }
  return props;
}

// Convert just the played line. Refuse broken move sequences instead of
// silently producing a different game for the engine.
export function parseGib(text, size = 19) {
  if (![9, 13, 19].includes(size)) throw new Error('Choose a 9, 13 or 19 line board.');
  const tags = Object.create(null);
  let root, node, number, count = 0;
  for (const raw of text.split(/\r\n?|\n/)) {
    const line = raw.trim();
    const prop = line.match(/^\\\[([A-Z0-9]+)=(.*)\\\]$/);
    if (prop) {
      tags[prop[1]] = prop[2].trim();
      continue;
    }
    if (!/^(?:INI|STO|SKI)\b/.test(line)) continue;
    const [kind, branch, seq, value, x, y] = line.split(/\s+/);
    if (branch !== '0' || !/^\d{1,6}$/.test(seq)) throw new Error('Unsupported Tygem variation or move number.');
    if (kind === 'INI') {
      if (root || !/^[0-9]$/.test(value)) throw new Error('Invalid or repeated Tygem game setup.');
      number = Number(seq);
      root = node = makeNode(metadata(tags, Number(value), size));
      continue;
    }
    if (!root || Number(seq) !== ++number || !/^[12]$/.test(value) || ++count > 4096) {
      throw new Error('Invalid or missing Tygem move near record ' + seq + '.');
    }
    const pass = kind === 'SKI' || (x === '-1' && y === '-1') || (x === '19' && y === '19');
    if (!pass && (!/^\d{1,2}$/.test(x) || !/^\d{1,2}$/.test(y) || +x >= size || +y >= size)) {
      throw new Error('Tygem move ' + count + ' is outside the board. Check the board size.');
    }
    const move = makeNode({ [value === '1' ? 'B' : 'W']: [pass ? '' : writePoint(+y * size + +x, size)] });
    node.children.push(move);
    node = move;
  }
  if (!count) throw new Error('No played moves found. Choose a Tygem GIB or SGF game file.');
  const total = tags.GAMEINFOMAIN?.match(/\bTCNT:(\d+)/)?.[1];
  if (Number(total) > count) throw new Error('This GIB is incomplete. Export the full game and try again.');
  return root;
}

export async function readGameFile(file, { fallbackEncoding = '', size = 19 } = {}) {
  const gib = /\.gib$/i.test(file.name);
  const ngf = /\.ngf$/i.test(file.name);
  if ((gib || ngf) && file.size > 8 * 1024 * 1024) throw new Error('Game file exceeds 8 MB.');
  const input = new Uint8Array(await file.arrayBuffer());
  if (ngf) return { roots: [parseNgf(input, fallbackEncoding)], filename: file.name.replace(/\.ngf$/i, '.sgf') };
  if (!gib) return { roots: parseSgfBytes(input, { fallbackEncoding }), filename: file.name };
  return { roots: [parseGib(decodeGib(input, fallbackEncoding), size)], filename: file.name.replace(/\.gib$/i, '.sgf') };
}
