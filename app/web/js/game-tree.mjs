import { $, element } from './ui.mjs';
import { treeLayout } from './game.mjs';
import { annotationFields, markupProperties, setupProperties } from './editing.mjs';
import { toGtp } from './coordinates.mjs';
import { colorName, moveOf } from './rules.mjs';
import { lossClass, beforeMoveResult } from './review.mjs';
import { treeScrollOffset } from './layout.mjs';

const svgNs = 'http://www.w3.org/2000/svg';
let view;

export function renderTree(item, line, snapshot, tabId, jump) {
  const container = $('tree');
  const scroll = $('tree-scroll');
  if (!view) {
    scroll.onscroll = () => updateWindow(view);
    scroll.onfocus = () => updateWindow(view);
    new ResizeObserver(() => {
      revealCurrent(view, scroll);
      updateWindow(view);
    }).observe(scroll);
  }
  if (view?.item !== item || view.revision !== item.revision || view.tabId !== tabId) {
    const layout = treeLayout(item.root);
    const rows = Array.from({ length: layout.rows }, () => []);
    const slots = new Map();
    for (const slot of layout.items) {
      rows[slot.row].push(slot);
      slots.set(slot.node.id, slot);
    }
    const contentWidth = Math.max(36, layout.columns * 35 + 12);
    container.style.height = Math.max(40, layout.rows * 35 + 10) + 'px';
    view = { item, revision: item.revision, tabId, rows, slots, contentWidth, buttons: new Map() };
  }
  const needsScroll = view.current !== item.current;
  view.current = item.current;
  view.jump = jump;
  view.snapshot = snapshot;
  if (view.line !== line) {
    view.line = line;
    view.route = new Set(line.map(node => node.id));
  }
  const focused = document.activeElement?.dataset.treeId;
  revealCurrent(view, scroll, needsScroll);
  updateWindow(view);
  if (focused && needsScroll) view.buttons.get(item.current)?.button.focus({ preventScroll: true });
}

function revealCurrent(view, scroll, moved = false) {
  const { clientWidth: width, clientHeight: height } = scroll;
  const resized = view.width !== width || view.height !== height;
  view.width = width;
  view.height = height;
  if (!width || !height || (!moved && !resized)) return;
  const slot = view.slots.get(view.current);
  const x = 12 + slot.col * 35;
  const y = 10 + slot.row * 35;
  const extra = view.contentWidth > width ? 35 : 0;
  $('tree').style.width = (view.contentWidth + extra) + 'px';
  scroll.scrollLeft = treeScrollOffset(x, scroll.scrollLeft, width, scroll.scrollWidth, true);
  scroll.scrollTop = treeScrollOffset(y, scroll.scrollTop, height, scroll.scrollHeight);
}

function updateWindow(view) {
  const scroll = $('tree-scroll');
  if (!scroll.clientWidth || !scroll.clientHeight) return;
  const { item, snapshot, route, buttons } = view;
  const { width, height } = item.size;
  const x0 = Math.max(0, Math.floor(scroll.scrollLeft / 35) - 1);
  const y0 = Math.max(0, Math.floor(scroll.scrollTop / 35) - 1);
  const x1 = Math.ceil((scroll.scrollLeft + scroll.clientWidth) / 35) + 1;
  const y1 = Math.min(view.rows.length, Math.ceil((scroll.scrollTop + scroll.clientHeight) / 35) + 2);
  const window = [x0, y0, x1, y1].join(',');
  if (window !== view.window) {
    view.window = window;
    buttons.clear();
    const container = $('tree');
    const fragment = document.createDocumentFragment();
    const svg = document.createElementNS(svgNs, 'svg');
    const x = x0 * 35, y = y0 * 35;
    const w = (x1 - x0 + 1) * 35, h = (y1 - y0 + 1) * 35;
    svg.style.left = x + 'px';
    svg.style.top = y + 'px';
    svg.setAttribute('width', w);
    svg.setAttribute('height', h);
    svg.setAttribute('viewBox', [x, y, w, h].join(' '));
    svg.setAttribute('aria-hidden', 'true');
    // Rows are ordered by depth. Each row starts with one diagonal branch edge.
    for (let row = y0; row < y1; row++) {
      const slots = view.rows[row];
      const first = Math.max(0, x0 - slots[0].col);
      const end = Math.min(slots.length, x1 - slots[0].col + 1);
      for (let index = first; index < end; index++) {
        const entry = createSlot(slots[index], width, height, view, svg);
        buttons.set(slots[index].node.id, entry);
        fragment.append(entry.button);
      }
    }
    const focused = document.activeElement?.dataset.treeId;
    container.replaceChildren(svg, fragment);
    if (focused) buttons.get(Number(focused))?.button.focus({ preventScroll: true });
  }
  for (const [id, { node, button, title, path }] of buttons) {
    const current = item.current === id;
    const after = snapshot.results.get(id);
    const before = beforeMoveResult(item, node, snapshot.results);
    const fallbackLoss = node.props.B ? (before?.rootInfo.winrate - after?.rootInfo.winrate) * 100 :
      node.props.W ? (after?.rootInfo.winrate - before?.rootInfo.winrate) * 100 : 0;
    const severity = lossClass(snapshot.swings.get(id)?.loss ?? fallbackLoss);
    if (button.dataset.loss !== severity) {
      button.dataset.loss = severity;
      button.title = severity ? title + ' · ' + severity : title;
      button.setAttribute('aria-label', button.title);
    }
    if (current !== button.hasAttribute('aria-current')) {
      if (current) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
      button.tabIndex = current ? 0 : -1;
    }
    path?.classList.toggle('selected', route.has(id));
  }
}

function createEdge(slot, svg) {
  const { col, row, parent } = slot;
  if (!parent) return;
  const ax = 24 + parent.col * 35;
  const ay = 22 + parent.row * 35;
  const x = 24 + col * 35;
  const y = 22 + row * 35;
  const path = document.createElementNS(svgNs, 'path');
  path.setAttribute('d', 'M' + ax + ' ' + ay + ' L' + (ax + 16) + ' ' + y + ' H' + x);
  path.classList.add('tree-edge');
  svg.append(path);
  return path;
}

function createSlot(slot, width, height, view, svg) {
  const { node, parent, count, col, row } = slot;
  const x = 24 + col * 35, y = 22 + row * 35;
  const path = createEdge(slot, svg);
  const move = moveOf(node, width, height);
  const color = move ? colorName(move.color) : '';
  const annotated = Object.keys(annotationFields).some(key => node.props[key]);
  const commented = Boolean(node.props.C || node.props.N);
  const marked = markupProperties.some(key => node.props[key]);
  const setup = setupProperties.some(key => node.props[key]);
  const title = (move ? 'Move ' + count + ' · ' + color + ' ' + (move.point >= 0 || move.point === null ? toGtp(move.point, width, height) : 'invalid') : parent ? 'Node after move ' + count : 'Start') +
    (node.props.N?.[0] ? ' · ' + node.props.N[0] : '') + (commented ? ' · Comment' : '') +
    (annotated ? ' · Annotated' : '') + (marked ? ' · Markup' : '') + (setup ? ' · Setup' : '');
  const button = element('button', { class: 'tree-node ' + color.toLowerCase(), title, 'aria-label': title, 'data-tree-id': node.id,
    tabindex: '-1' }, move ? count : parent ? '·' : '◇');
  button.style.left = x - 12 + 'px';
  button.style.top = y - 12 + 'px';
  if (annotated || commented) button.append(element('span', { class: 'tag', 'aria-hidden': 'true' }, (commented ? '✎' : '') + (annotated ? '!' : '')));
  if (marked || setup) button.append(element('span', { class: 'tag board-tag', 'aria-hidden': 'true' }, (marked ? '△' : '') + (setup ? '◫' : '')));
  button.addEventListener('click', () => view.jump(node.id));
  return { node, button, title, path };
}
