import test from 'node:test';
import assert from 'node:assert/strict';
import { parseGib, readGameFile } from '../web/js/tygem.mjs';
import { TygemRoom } from '../web/js/tygem-view.mjs';
import { Game } from '../web/js/game.mjs';
import { analysisSegments } from '../web/js/review.mjs';
import { parseSgf, serializeSgf } from '../web/js/sgf.mjs';

const moves = 'INI 0 1 0 &4\r\nSTO 0 2 1 3 3\r\nSTO 0 3 2 6 6\r\nSKI 0 4 1\r\nSTO 0 5 2 5 5';
const tag = (key, value) => '\\[' + key + '=' + value + '\\]\r\n';

test('GIB carries names, ranks, date, margin, komi, pass and move order into analysis', () => {
  const root = parseGib(tag('GAMEBLACKNAME', '홍 (2단)') + tag('GAMEWHITENAME', 'Kim (3K)') +
    tag('GAMEINFOMAIN', 'TCNT:4,GONGJE:65,GRLT:1,ZIPSU:25') + tag('GAMEDATE', '2026- 2- 9-10-30-11') + moves);
  const [saved] = parseSgf(serializeSgf([root]));
  assert.deepEqual(['PB','BR','PW','WR','RE','KM','DT'].map(k => saved.props[k][0]),
    ['홍','2단','Kim','3K','W+2.5','6.5','2026-02-09']);
  const game = new Game(saved);
  const [segment] = analysisSegments(game, game.line());
  assert.equal(segment.body.rules, 'korean');
  assert.deepEqual(segment.body.moves, [['B','D16'], ['W','G13'], ['B','pass'], ['W','F14']]);
  assert.equal(segment.targets.size, 5);
});

test('Tygem puts a third handicap stone in the upper left and White plays first', () => {
  const game = new Game(parseGib(tag('GAMETAG', 'S0,W4,G0,C2023:02:18:10:54') + 'INI 0 1 3 &4\nSTO 0 2 2 15 15'));
  assert.deepEqual(new Set(game.root.props.AB), new Set(['dp','pd','dd']));
  assert.deepEqual(game.root.props.RE, ['W+R']);
  assert.deepEqual(game.root.props.KM, ['0']);
  assert.equal(analysisSegments(game, game.line())[0].body.initialPlayer, 'W');
});

test('GIB supports board selection, result codes and unknown outcomes', () => {
  for (const [grlt, expected] of [[0,'B+4'], [3,'B+R'], [7,'B+T'], [8,'W+T'], [255,undefined]]) {
    const root = parseGib(tag('GAMEINFOMAIN', 'GRLT:' + grlt + ',ZIPSU:40') + moves, 9);
    assert.equal(root.props.RE?.[0], expected);
    assert.deepEqual(root.props.SZ, ['9']);
  }
  assert.equal(parseGib(moves, 13).props.SZ[0], '13');
});

test('invalid, truncated or branched records cannot silently change the line', () => {
  for (const text of ['', 'INI 0 1 0', moves + '\nINI 0 1 0', moves.replace('0 3 2', '0 9 2'),
    moves.replace('0 3 2', '1 3 2'), moves.replace('0 3 2', '0 3 4'), moves.replace('6 6', '20 5'),
    tag('GAMEINFOMAIN','TCNT:7') + moves, moves.replace('6 6', '0x10 6')]) assert.throws(() => parseGib(text));
  assert.throws(() => parseGib(moves, 6));
  assert.throws(() => parseGib(moves.replace('3 3', '12 3'), 9));
});

test('read real byte encodings and keep SGF output separate from the GIB input', async () => {
  for (const [region, bytes, name] of [['Korea',[0xb0,0xa1],'가'], ['China',[0xd6,0xd0],'中']]) {
    const file = new File([tag('GIBOKIND',region), '\\[GAMEBLACKNAME=', new Uint8Array(bytes), '\\]\r\n', moves], 'final.GIB');
    const { roots, filename } = await readGameFile(file);
    assert.equal(roots[0].props.PB[0], name);
    assert.equal(filename, 'final.sgf');
  }
  const { roots } = await readGameFile(new File(['(;B[aa])(;B[bb])'], 'games.sgfs'));
  assert.equal(roots.length, 2);
  await assert.rejects(readGameFile({ name: 'huge.gib', size: 9e6 }), /8 MB/);
});

test('GIB metadata cannot inject SGF properties or new branches', () => {
  const name = 'A]C[x];B[bb](;W[jj])!';
  const [game] = parseSgf(serializeSgf([parseGib(tag('GAMEBLACKNAME', name) + moves)]));
  assert.deepEqual(game.props.PB,[name]);
  assert.equal(game.props.C, undefined);
  assert.equal(new Game(game).line().length, 5);
});

test('room detaches the opener, returns to the same tab and recovers after close or blocked popups', () => {
  const room = new TygemRoom();
  let launches = 0, focuses = 0;
  const launch = () => {
    launches++;
    const child = { opener: {}, closed: false, focus() { focuses++; }, location: {
      replace(url) { assert.equal(child.opener, null); assert.equal(url, 'http://web.tygem.com/'); },
    } };
    return child;
  };
  assert.equal(room.launch(() => null), false);
  assert.equal(room.launch(launch), true);
  assert.equal(room.launch(launch), true);
  assert.equal(launches, 1);
  assert.equal(focuses, 1);
  room.child.closed = true;
  assert.equal(room.launch(launch), true);
  assert.equal(launches, 2);
});
