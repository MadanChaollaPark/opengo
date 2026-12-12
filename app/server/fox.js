'use strict';
const { OnlineError } = require('./online-transport');

// Restrict the browser to public recordings listed by the official site.
// Keep 64-bit game numbers as strings. Never forward page HTML or scripts.
function foxRecords(text) {
  const records = new Map();
  for (const m of text.matchAll(/href=["'](https:\/\/h5\.foxwq\.com\/yehunewshare\/\?[^"']+)["']/gi)) {
    const url = new URL(m[1].replaceAll('&amp;', '&'));
    const id = url.searchParams.get('chessid');
    const title = url.searchParams.get('title')?.trim().slice(0, 160);
    const size = url.searchParams.get('boardsize');
    if (title && /^\d{1,22}$/.test(id) && ['9','13','19'].includes(size)) records.set(id, { id, title, size });
    if (records.size === 20) break;
  }
  return [...records.values()];
}

let pending;
let expires = 0;
function latestFoxGames() {
  if (!pending || Date.now() > expires) {
    expires = Date.now() + 10 * 60 * 1000;
    pending = fetch('https://www.foxwq.com/qipu.html?lang=en', {
      redirect: 'error', signal: AbortSignal.timeout(10000),
    }).then(async response => {
      if (!response.ok) throw new Error();
      const games = foxRecords(await response.text());
      if (!games.length) throw new Error();
      return games;
    }).catch(() => {
      expires = Date.now() + 30000;
      throw new OnlineError('Could not load Fox games. Use the official game archive or try again later.', 502);
    });
  }
  return pending;
}
module.exports = { foxRecords, latestFoxGames };

// Only fetch public shared game records, never a client-supplied destination.
async function publicRecord(site, id, request = globalThis.fetch) {
  const valid = site === 'fox' ? /^\d{1,22}$/ : site === 'goquest' ? /^[A-Za-z0-9_-]{4,50}$/ : null;
  if (typeof id !== 'string' || !valid?.test(id)) {
    throw new OnlineError('Invalid shared game number.', 400);
  }
  const fox = site === 'fox';
  const url = fox ? 'https://h5.foxwq.com/yehuDiamond/chessbook_local/YHWQFetchChess?chessid=' + id :
    'https://kifu.questgames.net/game/' + id + '.json';
  try {
    const response = await request(url, { redirect: 'error', signal: AbortSignal.timeout(12000) });
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (fox && data.result === 0 && String(data.chessid) === id && typeof data.chess === 'string' && data.chess.length <= 5000000) {
      return { sgf: data.chess };
    }
    if (!fox && !data.error && Array.isArray(data.position?.moves) && data.position.moves.length <= 4096) {
      const { size, moves, komi } = data.position;
      return { size, komi: komi ?? data.komi, created: data.created, players: [0,1].map(i =>
        String(data.players?.[i]?.name || data.players?.[i]?.id || '').slice(0,100)),
        moves: moves.map(({ m, s }) => ({ m, s })) };
    }
  } catch { /* No private server responses or errors returned to the page. */ }
  throw new OnlineError('Could not open the public game. The link may have expired. Try a saved SGF file.', 502);
}
module.exports.publicRecord = publicRecord;
