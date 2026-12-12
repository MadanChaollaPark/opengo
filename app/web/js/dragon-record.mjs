import { parseSgf } from './sgf.mjs';
import { Game } from './game.mjs';
import { colorCode } from './rules.mjs';

export function dragonId(input) {
  const text = input.trim();
  let id = text;
  if (!/^\d+$/.test(text)) {
    let url;
    try { url = new URL(text); } catch {}
    if (!url || !['http:', 'https:'].includes(url.protocol) || !['dragongoserver.net', 'www.dragongoserver.net'].includes(url.hostname) ||
        !['/game.php', '/sgf.php'].includes(url.pathname)) throw new Error('Enter a Dragon Go Server game number or link.');
    id = url.searchParams.get('gid');
  }
  if (!/^\d{1,10}$/.test(id) || Number(id) <= 0 || Number(id) > 2147483647) throw new Error('Invalid DGS game number.');
  return Number(id);
}

export function dragonBoard(data) {
  const [root] = parseSgf(data.sgf);
  const game = new Game(root);
  const node = game.line().at(-1);
  const position = game.position(node.id);
  const result = root.props.RE?.[0] || '';
  const finished = /^[BW]\+|^(?:0|Draw|Void)$/i.test(result) && (!data.status || data.status === 'FINISHED');
  const turn = data.turn;
  const canMove = !finished && turn && position.width === turn.size && position.height === turn.size &&
    turn.color === colorCode(position.next) && turn.count === position.moveCount;
  return { game, node, position, finished, canMove };
}
