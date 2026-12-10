import { columnLabel, readPoint, expandPoints, starPoints, toGtp } from './coordinates.mjs';
import { BLACK, WHITE, play } from './rules.mjs';

const ink = '#432f1c';
const escapeXml = text => String(text).replace(/[&<>"']/g, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[character]);

export function canvasSurface(canvas, width, height) {
  const ratio = window.devicePixelRatio || 1;
  const bitmapWidth = Math.max(1, Math.round(width * ratio));
  const bitmapHeight = Math.max(1, Math.round(height * ratio));
  if (canvas.width !== bitmapWidth) canvas.width = bitmapWidth;
  if (canvas.height !== bitmapHeight) canvas.height = bitmapHeight;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(bitmapWidth / width, 0, 0, bitmapHeight / height, 0, 0);
  ctx.clearRect(0, 0, width, height);
  return ctx;
}

function painter(ctx) {
  const output = [];
  const gradient = (id, colors, radial) => {
    if (!ctx) {
      output.push('<defs><' + (radial ? 'radialGradient' : 'linearGradient') + ' id="' + id + '"' +
        (radial ? ' cx="32%" cy="24%" r="80%"' : ' x2="100%" y2="100%"') + '>' +
        colors.map(([offset, color]) => '<stop offset="' + offset + '" stop-color="' + color + '"/>').join('') +
        '</' + (radial ? 'radialGradient' : 'linearGradient') + '></defs>');
      return 'url(#' + id + ')';
    }
    return (x, y, radius, bottom) => {
      const fill = radial ? ctx.createRadialGradient(x - radius * .35, y - radius * .46, 0, x, y, radius * 1.06) :
        ctx.createLinearGradient(x, y, radius, bottom);
      for (const [offset, color] of colors) fill.addColorStop(offset, color);
      return fill;
    };
  };
  return {
    output, gradient,
    rect(x, y, w, h, fill, opacity = 1) {
      if (ctx) {
        ctx.globalAlpha = opacity; ctx.fillStyle = fill; ctx.fillRect(x, y, w, h);
      } else output.push('<rect x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '" fill="' + fill + '" opacity="' + opacity + '"/>');
    },
    circle(x, y, r, fill, stroke = 'none', lineWidth = 1, opacity = 1) {
      if (ctx) {
        ctx.globalAlpha = opacity; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2);
        if (fill !== 'none') { ctx.fillStyle = typeof fill === 'function' ? fill(x, y, r) : fill; ctx.fill(); }
        if (stroke !== 'none') { ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth; ctx.stroke(); }
      } else output.push('<circle cx="' + x + '" cy="' + y + '" r="' + r + '" fill="' + fill + '" stroke="' + stroke + '" stroke-width="' + lineWidth + '" opacity="' + opacity + '"/>');
    },
    line(points, stroke, lineWidth = 1, opacity = 1) {
      if (ctx) {
        ctx.globalAlpha = opacity; ctx.strokeStyle = stroke; ctx.lineWidth = lineWidth;
        ctx.lineJoin = 'round'; ctx.lineCap = 'round';
        ctx.beginPath(); ctx.moveTo(...points[0]);
        for (const point of points.slice(1)) ctx.lineTo(...point);
        ctx.stroke();
      } else output.push('<polyline points="' + points.map(point => point.join(',')).join(' ') + '" fill="none" stroke="' + stroke +
        '" stroke-width="' + lineWidth + '" stroke-linejoin="round" stroke-linecap="round" opacity="' + opacity + '"/>');
    },
    text(value, x, y, size, color, weight = 600) {
      if (ctx) {
        ctx.globalAlpha = 1; ctx.font = weight + ' ' + size + 'px system-ui, sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillStyle = color;
        ctx.fillText(value, x, y);
      } else output.push('<text x="' + x + '" y="' + y + '" font-family="system-ui, sans-serif" font-size="' + size +
        '" font-weight="' + weight + '" text-anchor="middle" dominant-baseline="central" fill="' + color + '">' + escapeXml(value) + '</text>');
    },
  };
}

export function boardGeometry(width, height, viewWidth, viewHeight, coordinates) {
  const margin = coordinates ? 2.05 : 1.35;
  const step = Math.min(viewWidth / (width - 1 + margin), viewHeight / (height - 1 + margin));
  const x0 = (viewWidth - step * (width - 1)) / 2;
  const y0 = (viewHeight - step * (height - 1)) / 2;
  return {
    x0, y0, step, x1: x0 + step * (width - 1), y1: y0 + step * (height - 1),
    xy: point => [x0 + (point % width) * step, y0 + Math.floor(point / width) * step],
    hit(x, y) {
      const col = Math.round((x - x0) / step);
      const row = Math.round((y - y0) / step);
      return col >= 0 && col < width && row >= 0 && row < height ? row * width + col : null;
    },
  };
}

export function bindBoardPointer(canvas, getGeometry, onHover, onClick) {
  function pointAt(event) {
    const { left, top } = canvas.getBoundingClientRect();
    return getGeometry()?.hit(event.clientX - left, event.clientY - top) ?? null;
  }
  function hover(event) {
    if (event.pointerType !== 'touch') onHover(pointAt(event));
  }
  canvas.addEventListener('pointerenter', hover);
  canvas.addEventListener('pointermove', hover);
  canvas.addEventListener('pointerleave', () => onHover(null));
  canvas.addEventListener('pointercancel', () => onHover(null));
  canvas.addEventListener('click', event => onClick(pointAt(event)));
}

export function placementPreview(position, point, color = position.next, options) {
  if (point != null && play(position, point, color, options).position) return { point, color };
}

export function coordinateFontSize(step, { coordinates, forceCoordinates }) {
  if (!coordinates) return 0;
  const size = Math.min(13, step * .42);
  return size >= 7.5 ? size : forceCoordinates ? 9 : 0;
}

export function drawBoard(view, viewWidth, viewHeight, ctx = null) {
  const { position, settings, node, variation = [], pv = [], candidates = [], hover, ownership, score, dead, special, pending, cursor,
    dim = node.props.DD } = view;
  const { width, height, stones } = position;
  const { xy, step, x0, x1, y0, y1 } = boardGeometry(width, height, viewWidth, viewHeight, settings.coordinates);
  const coordinateSize = coordinateFontSize(step, settings);
  const coordinateOffset = Math.min(step * .65, Math.max(0, step * 1.025 - coordinateSize * .65));
  const p = painter(ctx);
  const wood = p.gradient('wood', [[0, '#eac18a'], [.42, '#dcab70'], [.76, '#e5b77e'], [1, '#cf985b']], false);
  p.rect(0, 0, viewWidth, viewHeight, ctx ? wood(0, 0, viewWidth, viewHeight) : wood);
  for (let grain = 1; grain < 102; grain++) {
    const y = Math.sin(grain * 1433.187) / 2 + .5;
    const points = Array.from({ length: 14 }, (_, i) => [i / 13 * viewWidth, y * viewHeight + Math.sin(i * .49 + grain * .91) * Math.min(3, viewHeight / 120)]);
    p.line(points, grain % 4 ? '#8d572e' : '#fff1ce', grain % 5 === 0 ? 1.1 : .45, grain % 5 === 0 ? .12 : .07);
  }
  for (let x = 0; x < width; x++) {
    const xx = x0 + x * step;
    p.line([[xx, y0], [xx, y1]], ink, .86, .82);
    if (coordinateSize) for (const yy of [y0 - coordinateOffset, y1 + coordinateOffset]) p.text(columnLabel(x), xx, yy, coordinateSize, ink);
  }
  for (let y = 0; y < height; y++) {
    const yy = y0 + y * step;
    p.line([[x0, yy], [x1, yy]], ink, .86, .82);
    if (coordinateSize) for (const xx of [x0 - coordinateOffset, x1 + coordinateOffset]) p.text(height - y, xx, yy, coordinateSize, ink);
  }
  for (const point of starPoints(width, height)) p.circle(...xy(point), Math.min(3.1, step * .095), ink);
  if (ownership) for (const [point, confidence] of ownership.entries()) {
    if (Math.abs(confidence) < .14) continue;
    const [x, y] = xy(point);
    p.rect(x - step * .46, y - step * .46, step * .92, step * .92, confidence > 0 ? '#17211b' : '#fff8ea', Math.abs(confidence) * .62);
  }
  const black = p.gradient('black', [[0, '#5a5e59'], [.32, '#292d2a'], [.78, '#151a16'], [1, '#090c0a']], true);
  const white = p.gradient('white', [[0, '#ffffff'], [.52, '#f9f7ef'], [.85, '#dedbd0'], [1, '#b7b2a4']], true);
  const drawStone = (point, color, opacity = 1, scale = 1) => {
    const [x, y] = xy(point);
    const r = step * .475 * scale;
    p.circle(x + r * .08, y + r * .17, r, '#553419', 'none', 1, opacity * .25);
    p.circle(x, y, r, color === BLACK ? black : white, color === BLACK ? '#181b18' : '#aaa698', .65, opacity);
  };
  const dimmed = new Set(expandPoints(dim, width, height));
  for (const [point, color] of stones.entries()) {
    if (color) drawStone(point, color, dead?.has(point) || dimmed.has(point) ? .36 : 1);
  }
  const marked = new Set();
  const textColor = point => stones[point] === BLACK ? '#faf8ee' : '#38281a';
  const drawPointMark = (point, key) => {
    const [x, y] = xy(point);
    const r = step * .22;
    const line = (points, color = textColor(point)) => p.line(points, color, Math.max(1.1, step * .062));
    const center = step * .16;
    if (key === 'TR') line([[x, y - r], [x + r, y + r * .8], [x - r, y + r * .8], [x, y - r]]);
    if (key === 'SQ' || key === 'SL') line([[x-r, y-r], [x+r, y-r], [x+r, y+r], [x-r, y+r], [x-r, y-r]], key === 'SL' ? '#248066' : textColor(point));
    if (key === 'CR') p.circle(x, y, r, 'none', textColor(point), Math.max(1.1, step * .062));
    if (key === 'MA') {
      line([[x-r, y-r], [x+r, y+r]]);
      line([[x+r, y-r], [x-r, y+r]]);
    }
    if (key === 'DD' && !stones[point]) p.circle(x, y, r, '#f8edd1', 'none', 1, .55);
    if (key === 'TB' || key === 'TW') {
      p.rect(x-center, y-center, center*2, center*2, key === 'TB' ? '#222a24' : '#fff8e8', .95);
    }
  };
  for (const key of ['TR', 'SQ', 'CR', 'MA', 'SL', 'DD', 'TB', 'TW']) {
    for (const point of key === 'DD' ? dimmed : expandPoints(node.props[key], width, height)) {
      marked.add(point);
      drawPointMark(point, key);
    }
  }
  for (const value of node.props.LB ?? []) {
    const point = readPoint(value.slice(0, 2), width, height);
    if (point < 0 || value[2] !== ':') continue;
    marked.add(point);
    const label = value.slice(3);
    if (!stones[point]) p.circle(...xy(point), step * .38, '#e4b67d');
    p.text(label, ...xy(point), step * Math.min(.38, 1.1 / Math.max(1, label.length)), textColor(point), 750);
  }
  for (const key of ['LN', 'AR']) {
    for (const value of node.props[key] ?? []) {
      const [a, b] = value.split(':').map(location => readPoint(location, width, height));
      if (a < 0 || b < 0 || b === undefined || a === b) continue;
      const [start, end] = [xy(a), xy(b)];
      p.line([start, end], '#326349', step * .085);
      if (key === 'AR') {
        const angle = Math.atan2(end[1] - start[1], end[0] - start[0]);
        const wing = rotation => [end[0] - Math.cos(angle + rotation) * step * .42, end[1] - Math.sin(angle + rotation) * step * .42];
        p.line([wing(.53), end, wing(-.53)], '#326349', step * .085);
      }
    }
  }
  if (settings.moveNumbers !== 'none') for (const [point, number] of position.numbers.entries()) {
    if (position.placed[point] && !marked.has(point) && (settings.moveNumbers === 'all' || position.placed[point] > position.moveCount - settings.lastN)) {
      p.text(number, ...xy(point), step * .39, textColor(point), 720);
    }
  }
  if (position.last !== null && stones[position.last] && !marked.has(position.last)) {
    const [x, y] = xy(position.last);
    const numbered = settings.moveNumbers !== 'none';
    p.circle(x, y, step * (numbered ? .37 : .16), 'none', textColor(position.last), Math.max(1.4, step * .055));
  }
  if (score) for (const [point, color] of score.territory.entries()) if (color) drawPointMark(point, color === BLACK ? 'TB' : 'TW');
  for (const item of variation) {
    if (item.point === null || item.point < 0 || marked.has(item.point) || candidates.some(candidate => candidate.point === item.point)) continue;
    if (!stones[item.point]) drawStone(item.point, item.color, .38, .83);
    p.text(item.label, ...xy(item.point), step * .38, item.color === BLACK ? '#fff9ec' : '#2f291f', 800);
  }
  if (special?.point != null && special.point >= 0) {
    p.circle(...xy(special.point), step * .51, 'none', '#a03e41', Math.max(2, step * .09));
  }
  if (special?.bestPoint >= 0 && special.bestPoint !== special.point && !stones[special.bestPoint] && !candidates.some(candidate => candidate.point === special.bestPoint)) {
    p.circle(...xy(special.bestPoint), step * .34, 'none', '#275f8c', Math.max(2, step * .075));
  }
  if (!pv.length) for (const item of candidates) {
    if (item.point === null || item.point < 0) continue;
    const [x, y] = xy(item.point);
    p.circle(x, y, step * .46, item.fill, item.best ? '#163956' : '#fff9e0', Math.max(.8, step * .04));
    if (item.best) p.circle(x, y, step * .40, 'none', '#a8e0ff', Math.max(1, step * .055));
    if (step < 17) continue;
    const mode = settings.candidateLabels ?? 'winrate+visits';
    const rate = step < 40 && item.rate.endsWith('%') ? Math.round(parseFloat(item.rate)) + '%' : item.rate;
    const primary = mode === 'score' ? item.score : rate;
    const secondary = step < 24 ? '' : mode === 'winrate+visits' ? item.visits : mode === 'winrate+score' ? item.score : '';
    p.text(primary, x, y - (secondary ? step * .15 : 0), Math.min(23, step * .38, step * 1.35 / primary.length), '#fff', 800);
    if (secondary) p.text(secondary, x, y + step * .17, Math.min(17, step * .29, step * 1.35 / secondary.length), '#fff', 660);
  }
  for (const item of pv) {
    drawStone(item.point, item.color, .86);
    p.text(item.number, ...xy(item.point), step * .40, item.color === BLACK ? '#fff' : '#191b18', 800);
  }
  if (pending != null) p.circle(...xy(pending), step * .37, 'none', '#286249', Math.max(2, step * .07));
  if (hover && !pv.length && hover.point != null && !stones[hover.point] && !candidates.some(item => item.point === hover.point)) {
    drawStone(hover.point, hover.color, .58);
  }
  if (cursor != null) {
    p.circle(...xy(cursor), step * .48, 'none', '#f3edcf', Math.max(3, step * .12));
    p.circle(...xy(cursor), step * .48, 'none', '#235b48', Math.max(1.5, step * .06));
  }
  if (ctx) ctx.globalAlpha = 1;
  return p.output;
}

export function boardSvg(view, width, height) {
  const content = drawBoard(view, width, height).join('');
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height +
    '" viewBox="0 0 ' + width + ' ' + height + '" role="img" aria-label="Go board">' + content + '</svg>';
}

export function boardDescription(position) {
  return 'Go board, ' + position.width + ' by ' + position.height + ', ' + (position.next === WHITE ? 'White' : 'Black') +
    ' to move' + (position.last !== null ? ', last move ' + toGtp(position.last, position.width, position.height) : position.pass ? ', last move pass' : '');
}
