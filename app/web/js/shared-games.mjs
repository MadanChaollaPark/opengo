import { makeNode, parseSgf, serializeSgf } from './sgf.mjs';
import { readMove } from './coordinates.mjs';

export const additionalServers = ['fox', 'tygem', 'wbaduk', 'goquest', 'dragon'];

export function recordId(site, value) {
  const text = value.trim();
  const fox = site === 'fox';
  const valid = fox ? /^\d{1,22}$/ : /^[\w-]{4,50}$/;
  if (valid.test(text)) return text;
  let url;
  try { url = new URL(text); } catch {}
  if (url && ['http:', 'https:'].includes(url.protocol)) {
    const id = fox && url.hostname === 'h5.foxwq.com' ? url.searchParams.get('chessid') :
      !fox && url.hostname === 'kifu.questgames.net' ? url.pathname.match(/^\/go\/([\w-]+)\/?$/)?.[1] : null;
    if (id && valid.test(id)) return id;
  }
  throw new Error('Paste a public ' + (fox ? 'Fox Weiqi' : 'GoQuest') + ' game link or game ID.');
}

export function questSgf(data, fallbackKomi) {
  const size = Number(data.size);
  const komi = Number(data.komi ?? fallbackKomi);
  if (![9,13,19].includes(size) || !Number.isFinite(komi) || Math.abs(komi) > 100) throw new Error('Check the GoQuest board size and komi.');
  const props = { FF: ['4'], GM: ['1'], SZ: [String(size)], SO: ['GoQuest'], RU: ['Chinese'], KM: [String(komi)] };
  if (data.players[0]) props.PB = [data.players[0]];
  if (data.players[1]) props.PW = [data.players[1]];
  const date = String(data.created).match(/^\d{4}-\d\d-\d\d/);
  if (date) props.DT = [date[0]];
  const root = makeNode(props);
  let tail = root, last;
  for (const entry of data.moves) {
    if (entry.m) {
      const parsed = /^([BW])\[((?:[a-t]{2})?)\]$/.exec(entry.m);
      if (!parsed || readMove(parsed[2], size, size) === -1) throw new Error('Invalid GoQuest move.');
      last = parsed[1];
      const node = makeNode({ [last]: [parsed[2]] });
      tail.children.push(node);
      tail = node;
    }
    if (last && /^LOSE:(RESIGN|TIME)\b/.test(entry.s)) props.RE = [last + (entry.s.startsWith('LOSE:TIME') ? '+T' : '+R')];
  }
  if (!last) throw new Error('The GoQuest game has no moves.');
  return serializeSgf([root], { utf8: true });
}

export function foxSgf(text) {
  const roots = parseSgf(text, { foxLineBreaks: true });
  if (roots.length !== 1) throw new Error('Expected a single Fox game.');
  const p = roots[0].props;
  // Some Fox files repeat AP or omit it despite using scaled komi.
  if (Math.abs(Number(p.KM?.[0])) >= 50 && !p.AP?.some(a => /(?:^|:)foxwq(?:$|:)/i.test(a))) {
    p.AP = [...p.AP || [], 'foxwq'];
  }
  return serializeSgf(roots, { utf8: true });
}
