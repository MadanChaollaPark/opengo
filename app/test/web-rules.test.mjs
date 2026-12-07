import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BLACK, WHITE, emptyPosition, applySetup, play, ruleOptions } from '../web/js/rules.mjs';
import { Game } from '../web/js/game.mjs';
import { parseSgf } from '../web/js/sgf.mjs';
import { calculateScore, toggleDead } from '../web/js/scoring.mjs';

test('captures surrounded opposing groups, updates prisoners, and preserves the old position', () => {
  const initial = applySetup(emptyPosition(5, 5), { AB: ['bb', 'db', 'bc', 'dc', 'ca'], AW: ['cb', 'cc'] });
  const outcome = play(initial, 17);
  assert.deepEqual(outcome.position.captures, [0, 2, 0]);
  assert.equal(outcome.position.stones[7], 0);
  assert.equal(outcome.position.stones[12], 0);
  assert.equal(initial.stones[7], WHITE);
  assert.equal(outcome.position.numbers[17], 1);
  assert.match(play(outcome.position, 17).error, /occupied/);
});

test('simple ko prevents immediate recapture and allows later recapture; superko rejects the repeated board', () => {
  const initial = applySetup(emptyPosition(5, 5), { AB: ['bc', 'dc', 'cb'], AW: ['cc', 'bd', 'dd', 'ce'] });
  const capture = play(initial, 17);
  assert.deepEqual(capture.position.ko, { point: 12, color: WHITE });
  assert.match(play(capture.position, 12).error, /^Ko/);
  const passed = play(play(capture.position, null, WHITE, { superko: 'positional' }).position, null, BLACK, { superko: 'positional' }).position;
  assert.equal(play(passed, 12).position.stones[12], WHITE);
  assert.match(play(passed, 12, WHITE, { superko: 'positional' }).error, /Superko/);
});

test('snapback is legal and takes the full capturing group', () => {
  const [root] = parseSgf('(;SZ[4]AW[aa:ca][bc][dc:dd]AB[da][bb:cb][ac:ad][cc:cd]PL[W])');
  const initial = new Game(root).position();
  const captured = play(initial, 7).position;
  assert.equal(captured.captures[WHITE], 1);
  assert.equal(captured.ko, null);
  const returned = play(captured, 3).position;
  assert.equal(returned.captures[BLACK], 3);
  for (const point of [7, 11, 15]) assert.equal(returned.stones[point], 0);
});

test('rules distinguish illegal suicide, allowed multi-stone suicide, and positional repetition', () => {
  const surrounded = applySetup(emptyPosition(3, 3), { AW: ['ba', 'ab', 'cb', 'bc'] });
  for (const rules of ['japanese', 'new-zealand', 'tromp-taylor']) {
    assert.match(play(surrounded, 4, BLACK, ruleOptions(rules)).error, /Single-stone suicide/);
  }
  const group = applySetup(emptyPosition(3, 3), { AB: ['aa'], AW: ['ca', 'ab', 'bb'] });
  assert.match(play(group, 1, BLACK, ruleOptions('japanese')).error, /Suicide/);
  for (const rules of ['new-zealand', 'tromp-taylor']) {
    const legal = play(group, 1, BLACK, ruleOptions(rules)).position;
    assert.equal(legal.captures[WHITE], 2);
    assert.equal(legal.stones[0], 0);
    assert.equal(legal.stones[1], 0);
    assert.equal(legal.next, WHITE);
  }
});

test('dead-group selection and Japanese territory vs Chinese area scoring', () => {
  const initial = applySetup(emptyPosition(5, 3), { AB: ['ba:bc'], AW: ['da:dc', 'ec'] });
  const dead = toggleDead(initial, new Set(), 3);
  assert.deepEqual([...dead].sort((a, b) => a - b), [3, 8, 13, 14]);
  const japanese = calculateScore(initial, dead, 'japanese', 6.5);
  const chinese = calculateScore(initial, dead, 'chinese', 6.5);
  assert.equal(japanese.area[BLACK], 12);
  assert.equal(japanese.prisoners[BLACK], 4);
  assert.equal(japanese.result, 'B+9.5');
  assert.equal(chinese.counts[BLACK], 3);
  assert.equal(chinese.result, 'B+8.5');
  assert.equal(toggleDead(initial, dead, 13).size, 0);
  assert.equal(calculateScore(emptyPosition(5, 5)).result, '0');
});

test('Japanese scoring can mark enclosed eye space neutral in seki', () => {
  const position = applySetup(emptyPosition(5, 3), { AB: ['ba:bc'], AW: ['da:dc'] });
  const neutral = new Set([0]);
  assert.deepEqual(calculateScore(position, new Set(), 'japanese', 0, neutral).area, [0, 0, 3]);
  assert.deepEqual(calculateScore(position, new Set(), 'chinese', 0, neutral).area, [0, 3, 3]);
});
