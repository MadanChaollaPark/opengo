import test from 'node:test';
import assert from 'node:assert/strict';
import { DragonSession } from '../server/dragon.js';
import { foxRecords, publicRecord } from '../server/fox.js';
import { dragonBoard, dragonId } from '../web/js/dragon-record.mjs';
import { questSgf, foxSgf, recordId } from '../web/js/shared-games.mjs';
import { readGameFile } from '../web/js/tygem.mjs';
import { parseSgf } from '../web/js/sgf.mjs';
import { Game } from '../web/js/game.mjs';
import { analysisSegments } from '../web/js/review.mjs';
import { readFileSync } from 'node:fs';
import { additionalServers } from '../web/js/shared-games.mjs';
import { serverNames } from '../web/js/automatch.mjs';

test('nine online providers are selectable without adding external services to Automatch', () => {
  const html = readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
  const names = [...html.matchAll(/data-action="online-([a-z]+)"/g)].map(m => m[1]);
  assert.deepEqual(names.sort(), ['dragon','fox','goquest','kgs','ogs','pandanet','playok','tygem','wbaduk']);
  assert.deepEqual([...Object.keys(serverNames),...additionalServers].sort(), names);
  for (const name of names) assert.ok(html.includes('id="' + name + '"'));
  assert.equal(new Set([...html.matchAll(/\bid="([^"]+)"/g)].map(m => m[1])).size, html.match(/\bid="/g).length);
});

test('Fox game links preserve 64-bit IDs and use a fixed HTTPS endpoint', async () => {
  const id = '1797063629010001899';
  const href = 'https://h5.foxwq.com/yehunewshare/?chessid=' + id + '&amp;title=First+game&amp;boardsize=19';
  const html = '<a href="' + href + '">Game</a>';
  assert.deepEqual(foxRecords(html + html + html.replace('foxwq.com', 'bogus.invalid')), [{ id, title: 'First game', size: '19' }]);
  assert.equal(recordId('fox', href), id);
  assert.throws(() => recordId('fox', 'https://bogus.invalid/?chessid=' + id));
  const response = await publicRecord('fox', id, async (url, options) => {
    assert.equal(new URL(url).hostname, 'h5.foxwq.com');
    assert.equal(options.redirect, 'error');
    return Response.json({ result: 0, chessid: id, chess: '(;KM[650]RU[Japanese]AP[GNU Go];B[cc])' });
  });
  const game = new Game(parseSgf(foxSgf(response.sgf))[0]);
  assert.equal(analysisSegments(game,game.line())[0].body.komi, 6.5);
  for (const [site, value] of [['fox','123&x=1'], ['goquest','../x'], ['bogus','1234']]) {
    await assert.rejects(publicRecord(site, value), /Invalid/);
  }
});

test('Fox handles escaped line breaks between tokens and keeps comments and variations intact', () => {
  const text = String.raw`(;GM[1]FF[4]\r\nSZ[19]C[a\\r\\n\]b]\r\n;B[qd]\r\n(;W[pp])\n(;W[dc]))`;
  assert.throws(() => parseSgf(text), SyntaxError);
  const [root] = parseSgf(foxSgf(text));
  assert.deepEqual(root.props.C, [String.raw`a\r\n]b`]);
  assert.deepEqual(root.children[0].children.map(node => node.props.W[0]), ['pp', 'dc']);
  assert.throws(() => foxSgf('(;GM[1]\\xSZ[19])'), SyntaxError);
});

test('GoQuest record converts passes, escaped names, resignation, size and komi', async () => {
  const id = recordId('goquest','https://kifu.questgames.net/go/a1b2c3?x=1');
  const game = await publicRecord('goquest',id, async url => {
    assert.equal(url,'https://kifu.questgames.net/game/a1b2c3.json');
    return Response.json({ players:[{ name:'a]x' }, { id:'white' }], created:'2025-01-08T12:00:00Z',
      position:{ size:13, moves:[{m:'B[ad]'},{m:'W[]'},{m:'B[cc]'},{s:'LOSE:RESIGN'}] } });
  });
  const [root] = parseSgf(questSgf(game,7));
  assert.deepEqual(root.props.PB, ['a]x']);
  assert.deepEqual(root.props.RE, ['B+R']);
  assert.deepEqual(root.props.DT, ['2025-01-08']);
  assert.deepEqual(root.props.SZ, ['13']);
  assert.deepEqual(root.props.KM, ['7']);
  assert.deepEqual(root.children[0].children[0].props.W, ['']);
  assert.throws(() => questSgf({ ...game,moves:[{m:'W[ss]'}] },7));
  await assert.rejects(publicRecord('goquest', id, async () => Response.json({ error:'Game not found' })), /expired/);
});

test('WBaduk NGF files replay in board coordinates and reject missing moves', async () => {
  const raw = 'Rated game\r\n19\r\nWhite 2K\r\nBlack 2K\r\nWBaduk\r\n0\r\n0\r\n6\r\n20261212\r\n5\r\nWhite wins by resign!\r\n2\r\nPMABBREER\r\nPMACWEEEE';
  const { roots, filename } = await readGameFile(new File([raw], 'export.NGF'));
  const game = new Game(roots[0]);
  assert.equal(filename,'export.sgf');
  assert.deepEqual(game.root.props.RE, ['W+R']);
  assert.deepEqual(game.root.props.KM, ['6.5']);
  assert.deepEqual(game.root.props.PW, ['White']);
  assert.deepEqual(analysisSegments(game,game.line())[0].body.moves,[['B','R16'],['W','D16']]);
  await assert.rejects(readGameFile(new File([raw.replace('PMACWEEEE','')],'a.ngf')), /Missing/);
  await assert.rejects(readGameFile(new File([raw.replace('WEEEE','WZEEE')],'a.ngf')), /outside/);
});

test('DGS public SGF is viewable without login, only a finished game is reviewable', async () => {
  assert.equal(dragonId('https://www.dragongoserver.net/game.php?gid=73'),73);
  assert.throws(() => dragonId('https://bogus.invalid/game.php?gid=1'));
  const session = new DragonSession(async (url, options) => {
    assert.equal(url.hostname,'www.dragongoserver.net');
    assert.equal(url.searchParams.get('owned_comments'),'N');
    assert.equal(options.headers.has('Cookie'),false);
    return new Response('(;SZ[9]RE[W+R];B[dd])');
  });
  const game = await session.action({action:'open',id:73});
  assert.ok(dragonBoard(game).finished);
  assert.ok(!dragonBoard({...game, status:'PLAY'}).finished);
  assert.ok(!dragonBoard({ sgf:'(;SZ[9];B[dd])' }).finished);
  await assert.rejects(session.action({action:'move',id:73,move:'D3'}), /Reopen/);
});

function fakeDgs() {
  const info = {id:73, my_id:8, move_uid:8,move_color:'W',move_id:1, move_count:1, size:9, game_type:'GO',status:'PLAY'};
  const moves = [];
  const session = new DragonSession(async (url, options) => {
    assert.ok(!url.href.includes('temporary-pass'));
    const form = options.body;
    if (url.pathname === '/login.php') {
      assert.equal(options.method,'POST');
      return new Response('Ok',{headers:{'Set-Cookie':'handle=demo; Path=/'}});
    }
    assert.equal(options.headers.get('Cookie'),'handle=demo');
    if (url.pathname === '/sgf.php') return new Response('(;SZ[9];B[dd])');
    const cmd = form.get('cmd');
    if (cmd === 'list') {
      assert.equal(form.get('lstyle'),'json');
      return Response.json({error:'',list_result:[info]});
    }
    if (cmd === 'info') return Response.json({error:'',...info});
    if (cmd === 'move') moves.push([form.get('gid'), form.get('move_id'), form.get('move')]);
    return Response.json({error:''});
  });
  return {session, info, moves};
}

test('DGS matches move tickets to game, user and turn and disallows resubmission',async () => {
  const {session, moves} = fakeDgs();
  const data = await session.action({action:'login',username:'demo',password:'temporary-pass'});
  assert.equal(data.games[0].mine,true);
  assert.ok(!JSON.stringify(data).includes('temporary-pass'));
  const record = await session.action({action:'open',id:73});
  assert.ok(dragonBoard(record).canMove);
  const move = {action:'move',id:73,move:'C2',nonce:record.turn.nonce};
  await assert.rejects(session.action({...move,id:74}),/Reopen/);
  await assert.rejects(session.action({...move,move:'Z1'}),/intersection/);
  await session.action(move);
  await assert.rejects(session.action(move),/Reopen/);
  assert.deepEqual(moves,[['73','1','c2']]);
  assert.deepEqual(await session.action({action:'logout'}),{name:''});
});

test('DGS declines stale moves and never offers a scoring move',async () => {
  const {session, info, moves} = fakeDgs();
  await session.action({action:'login',username:'demo',password:'temporary-pass'});
  const game = await session.action({action:'open',id:73});
  info.move_id++;
  await assert.rejects(session.action({action:'move',id:73,move:'PASS',nonce:game.turn.nonce}), /changed/);
  info.status = 'SCORE';
  assert.ok(!(await session.action({action:'open',id:73})).turn);
  assert.deepEqual(moves,[]);
});

test('GoQuest reads a shared message and rejects ambiguous or unrelated links', () => {
  const url = 'https://kifu.questgames.net/go/abc123';
  assert.equal(recordId('goquest', '囲碁クエスト【9路】棋譜 Black vs White\n' + url + ' #囲碁'), 'abc123');
  assert.throws(() => recordId('goquest', url + ' ' + url));
  assert.throws(() => recordId('goquest', 'Game https://example.org/go/abc123'));
  assert.throws(() => recordId('goquest', 'https://example.org/?url=' + url));
});

test('GoQuest saves scored wins for either side and jigo, independent of who passed last', () => {
  for (const [margin, result] of [['-2','W+2'], ['4','B+4'], ['0','0'], ['-1.5', 'W+1.5'], ['bad',undefined]]) {
    const data = { size: 9, players: [], moves: [{m:'B[]'},{m:'W[]', s:'SCORE:' + margin}] };
    const [root] = parseSgf(questSgf(data,7));
    assert.equal(root.props.RE?.[0], result);
    assert.deepEqual(root.children[0].children[0].props.W, ['']);
  }
});
