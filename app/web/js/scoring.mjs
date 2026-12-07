import { BLACK, WHITE, neighbors, groupAt } from './rules.mjs';

export function toggleDead(position, dead, point) {
  const group = groupAt(position.stones, point, position.width, position.height).stones;
  const result = new Set(dead);
  for (const stone of group) {
    if (dead.has(point)) result.delete(stone);
    else result.add(stone);
  }
  return result;
}

export function calculateScore(position, dead = new Set(), method = 'japanese', komi = 0, neutral = new Set()) {
  const { width, height } = position;
  const stones = position.stones.slice();
  const prisoners = [...position.captures];
  for (const point of dead) {
    const color = stones[point];
    if (color) prisoners[3 - color]++;
    stones[point] = 0;
  }
  const territory = new Uint8Array(stones.length);
  const regions = new Int32Array(stones.length).fill(-1);
  const visited = new Uint8Array(stones.length);
  const totals = [0, 0, komi];
  const area = [0, 0, 0];
  const counts = [0, 0, 0];
  for (let point = 0; point < stones.length; point++) {
    if (stones[point]) {
      counts[stones[point]]++;
      continue;
    }
    if (visited[point]) continue;
    const region = [point];
    const borders = new Set();
    visited[point] = 1;
    for (const member of region) {
      for (const adjacent of neighbors(member, width, height)) {
        if (stones[adjacent]) borders.add(stones[adjacent]);
        else if (!visited[adjacent]) {
          region.push(adjacent);
          visited[adjacent] = 1;
        }
      }
    }
    // In Japanese scoring an otherwise enclosed region can be neutral in seki.
    if (borders.size === 1) {
      const [color] = borders;
      for (const member of region) regions[member] = point;
      if (method === 'japanese' && neutral.has(point)) continue;
      for (const member of region) territory[member] = color;
      area[color] += region.length;
    }
  }
  for (const color of [BLACK, WHITE]) totals[color] += area[color] + (method === 'chinese' ? counts[color] : prisoners[color]);
  const margin = Number(Math.abs(totals[BLACK] - totals[WHITE]).toFixed(6));
  const result = margin ? (totals[BLACK] > totals[WHITE] ? 'B+' : 'W+') + margin : '0';
  return { territory, regions, area, counts, prisoners, totals, result };
}

// A short-range influence estimate for the editor when KataGo is unavailable.
export function influenceEstimate(position, { rules, komi }) {
  const { stones, width, captures } = position;
  const ownership = new Float32Array(stones.length);
  const placed = [];
  for (const [point, color] of stones.entries()) {
    if (color) placed.push([point % width, Math.floor(point / width), color === BLACK ? 1 : -1]);
  }
  const territory = rules === 'japanese' || rules === 'korean';
  let scoreLead = (territory ? captures[BLACK] - captures[WHITE] : 0) - komi;
  for (const [point, color] of stones.entries()) {
    let influence = color === BLACK ? 1 : color === WHITE ? -1 : 0;
    if (!color) {
      const x = point % width, y = Math.floor(point / width);
      for (const [ax, ay, sign] of placed) {
        const distance = Math.abs(x - ax) + Math.abs(y - ay);
        if (distance <= 4) influence += sign / (distance * distance);
      }
      influence = Math.min(1, Math.max(-1, influence));
      if (Math.abs(influence) < .14) influence = 0;
    }
    ownership[point] = influence;
    if (!territory || !color) scoreLead += influence;
  }
  return { ownership, scoreLead };
}
