import assert from 'node:assert/strict';
import { test } from 'node:test';
import { moveTicks } from '../web/js/graph.mjs';
import { graphHeightLimits, treeScrollOffset } from '../web/js/layout.mjs';

test('graph uses even intervals for short and long games', () => {
  const positions = last => Array.from({ length: last + 1 }, (_, number) => ({ number }));
  const labels = (line, count) => moveTicks(line, count).map(tick => tick.number);
  assert.deepEqual(labels(positions(11), 8), [0, 2, 4, 6, 8, 10]);
  assert.deepEqual(labels(positions(11), 6), [0, 5, 10]);
  assert.deepEqual(labels(positions(261), 8), [0, 50, 100, 150, 200, 250]);
  assert.deepEqual(labels(positions(0), 8), [0]);
  assert.deepEqual(labels([], 8), []);
});

test('graph ticks keep the SGF move number for positions with custom numbering', () => {
  const line = [0, 1, 12, 12, 13].map(number => ({ number }));
  assert.deepEqual(moveTicks(line, 8), [
    { index: 0, number: 0 }, { index: 1, number: 1 }, { index: 2, number: 12 }, { index: 4, number: 13 },
  ]);
});

test('graph default follows viewport height and resize leaves room for the board', () => {
  assert.deepEqual(graphHeightLimits(768, 683, 46, false), { min: 82, max: 176, preferred: 118 });
  assert.deepEqual(graphHeightLimits(1080, 995, 46, false), { min: 82, max: 301, preferred: 166 });
  assert.deepEqual(graphHeightLimits(500, 397, 55, false), { min: 82, max: 82, preferred: 82 });
  assert.deepEqual(graphHeightLimits(844, 0, 0, true), { min: 82, max: 380, preferred: 130 });
});

test('tree scroll keeps context when possible and clamps to actual content edges', () => {
  assert.equal(treeScrollOffset(152, 35, 349, 432), 35);
  assert.equal(treeScrollOffset(397, 0, 349, 432), 83);
  assert.equal(treeScrollOffset(12, 83, 349, 432), 0);
  assert.equal(treeScrollOffset(538, 0, 349, 1000, true), 390);
  assert.equal(treeScrollOffset(397, 0, 375, 467, true), 75);
  assert.equal(treeScrollOffset(45, 0, 32, 150), 41);
  assert.equal(treeScrollOffset(12, 0, 349, 47), 0);
});
