import { canvasSurface } from './board.mjs';
import { lossClass } from './review.mjs';
import { hasSetup, moveOf, nextMoveNumber } from './rules.mjs';

export const percent = value => Number.isFinite(value) ? (value * 100).toFixed(1) + '%' : '—';
export const signed = (value, digits = 1) => Number.isFinite(value) ? (value >= 0 ? '+' : '−') + Math.abs(value).toFixed(digits) : '—';
export const lead = value => Number.isFinite(value) ? value === 0 ? 'Even' : (value > 0 ? 'B+' : 'W+') + Math.abs(value).toFixed(1) : '—';
export const swingChange = swing => signed(swing.change) + ' pp' +
  (Number.isFinite(swing.scoreChange) ? ' · ' + signed(swing.scoreChange) + ' pts' : '');
export const graphWinrate = (rate, metric) => metric === 'winrateWhite' && Number.isFinite(rate) ? 1 - rate : rate;

export function graphX(rect, count) {
  const left = 43;
  const right = Math.max(left + 1, rect.width - 17);
  return {
    left, right,
    x: index => count > 1 ? left + index / (count - 1) * (right - left) : left,
    index: x => Math.max(0, Math.min(count - 1, Math.round((x - left) / (right - left) * (count - 1)))),
  };
}

export function moveTicks(line, maxTicks) {
  const last = line.length - 1;
  const interval = Math.max(1, last / Math.max(1, maxTicks - 1));
  const magnitude = 10 ** Math.floor(Math.log10(interval));
  const step = [1, 2, 5, 10].map(n => n * magnitude).find(n => n >= interval);
  const ticks = [];
  for (let index = 0; index <= last; index += step) {
    const { number } = line[index];
    if (ticks.at(-1)?.number !== number) ticks.push({ index, number });
  }
  return ticks;
}

const graphLines = new WeakMap();

export function graphPositions(line, { width, height }) {
  if (graphLines.has(line)) return graphLines.get(line);
  const points = [];
  const byId = new Map();
  let number = 0;
  for (const node of line) {
    const move = moveOf(node, width, height);
    const played = move && move.point !== -1;
    if (played) number = nextMoveNumber(node, number);
    if (!points.length || played || hasSetup(node.props)) points.push({ ...node, number });
    byId.set(node.id, points.at(-1).id);
  }
  const graph = { points, byId };
  graphLines.set(line, graph);
  return graph;
}

export function drawGraph(canvas, line, results, current, metric, swings, major, branch) {
  const rect = canvas.getBoundingClientRect();
  if (rect.width < 1 || rect.height < 1) return;
  const { left, right, x } = graphX(rect, line.length);
  const ctx = canvasSurface(canvas, rect.width, rect.height);
  const css = getComputedStyle(canvas);
  const color = name => css.getPropertyValue('--' + name).trim();
  const top = 9;
  const bottom = Math.max(top + 5, rect.height - 21);
  const winrate = metric !== 'scoreLead';
  const values = line.map(({ id }) => {
    const info = results.get(id)?.rootInfo;
    return winrate ? graphWinrate(info?.winrate, metric) : info?.scoreLead;
  });
  let maxLead = 0;
  if (metric === 'scoreLead') for (const value of values) {
    if (Number.isFinite(value)) maxLead = Math.max(maxLead, Math.abs(value));
  }
  const extent = winrate ? .5 : Math.max(5, Math.ceil(maxLead / 5) * 5);
  const center = winrate ? .5 : 0;
  const y = value => top + (center + extent - value) / (extent * 2) * (bottom - top);
  ctx.font = '10px system-ui';
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'right';
  for (const fraction of [1, .5, 0, -.5, -1]) {
    const value = center + fraction * extent;
    const ordinate = y(value);
    ctx.strokeStyle = color('line');
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(left, ordinate); ctx.lineTo(right, ordinate); ctx.stroke();
    if (fraction === Math.trunc(fraction)) {
      ctx.fillStyle = color('muted');
      ctx.fillText(winrate ? Math.round(value * 100) + '%' : value ? (value > 0 ? 'B+' : 'W+') + Math.abs(value) : '0', left - 7, ordinate);
    }
  }
  ctx.textAlign = 'center';
  ctx.fillStyle = color('muted');
  const tickCount = Math.max(2, Math.min(8, Math.floor((right - left) / 55) + 1));
  for (const { index, number } of moveTicks(line, tickCount)) ctx.fillText(number, x(index), bottom + 12);
  const runs = [];
  let run;
  for (const [index, value] of values.entries()) {
    if (!Number.isFinite(value)) { run = null; continue; }
    if (!run) { run = []; runs.push(run); }
    run.push([x(index), y(value)]);
  }
  for (const points of runs) {
    const trace = () => {
      ctx.beginPath();
      ctx.moveTo(...points[0]);
      for (const point of points.slice(1)) ctx.lineTo(...point);
    };
    if (points.length > 1) {
      for (const [edge, fill] of [[top, 'graph-fill'], [bottom, 'graph-dark-fill']]) {
        trace();
        ctx.lineTo(points.at(-1)[0], edge);
        ctx.lineTo(points[0][0], edge);
        ctx.closePath();
        ctx.fillStyle = color(fill);
        ctx.fill();
      }
      trace();
      ctx.strokeStyle = color('graph-line');
      ctx.lineWidth = 1.8;
      ctx.stroke();
    }
  }
  for (const [index, value] of values.entries()) {
    if (!Number.isFinite(value)) continue;
    const id = line[index].id;
    const severity = lossClass(swings.get(id)?.loss ?? 0);
    const important = major.has(id);
    ctx.fillStyle = color(severity || 'graph-line');
    ctx.beginPath();
    ctx.arc(x(index), y(value), important ? 4.3 : severity ? 3 : 2, 0, Math.PI * 2);
    ctx.fill();
    if (important) {
      ctx.strokeStyle = color('ink');
      ctx.lineWidth = 1.15;
      ctx.stroke();
    }
  }
  const fork = branch === undefined ? -1 : line.findIndex(node => node.id === branch);
  if (fork >= 0) {
    const at = x(fork);
    ctx.strokeStyle = color('green-ink');
    ctx.lineWidth = 2;
    ctx.setLineDash([4, 3]);
    ctx.beginPath(); ctx.moveTo(at, top + 6); ctx.lineTo(at, bottom); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = color('green-ink');
    ctx.fillRect(at - 3, top, 6, 6);
  }
  const index = line.findIndex(node => node.id === current);
  if (index >= 0) {
    ctx.strokeStyle = color('quiet');
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath(); ctx.moveTo(x(index), top); ctx.lineTo(x(index), bottom); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = color('green-ink');
    ctx.beginPath();
    ctx.moveTo(x(index) - 4, bottom + 1); ctx.lineTo(x(index) + 4, bottom + 1); ctx.lineTo(x(index), bottom - 5);
    ctx.fill();
  }
}

