import { makeNode, copyBranch, reserveNodeIds } from './sgf.mjs';
import { boardSize, expandPoints, writePoint } from './coordinates.mjs';
import { BLACK, WHITE, colorCode, emptyPosition, applyNode, applySetup, hasSetup, moveOf, nextMoveNumber, play } from './rules.mjs';

const gameInfoProperties = new Set('AN BR BT CP DT EV GC GN HA KM ON OT PB PC PW RE RO RU SO TM US WR WT'.split(' '));

export function gameInfoNode(line) {
  return line.find(node => Object.keys(node.props).some(key => gameInfoProperties.has(key)));
}

function continuationError(nodes, position, options, protectSetup = false) {
  const stack = nodes.map(node => ({ node, position })).reverse();
  while (stack.length) {
    const { node, position: before } = stack.pop();
    let next = applySetup(before, node.props);
    if (protectSetup && next !== before &&
        before.stones.some((stone, point) => stone && next.stones[point] && stone !== next.stones[point])) {
      return 'A setup node would replace an existing stone.';
    }
    const move = moveOf(node, next.width, next.height);
    if (move) {
      const moveNumber = nextMoveNumber(node, next.moveNumber);
      const result = play(next, move.point, move.color, { ...options, moveNumber });
      if (result.error) return 'Move ' + moveNumber + ': ' + result.error + '.';
      next = result.position;
    }
    for (let i = node.children.length - 1; i >= 0; i--) stack.push({ node: node.children[i], position: next });
  }
}

export function newGame(width = 19, height = width, props = {}) {
  return makeNode({ FF: ['4'], GM: ['1'], CA: ['UTF-8'], AP: ['GoBan Studio:1'],
    SZ: [width === height ? String(width) : width + ':' + height],
    KM: ['6.5'], RU: ['Japanese'], ...props });
}

export function treeLayout(root) {
  const { width, height } = boardSize(root);
  let rows = 1;
  let columns = 0;
  const items = [];
  const stack = [{ node: root, col: 0, row: 0, parent: null, count: 0 }];
  while (stack.length) {
    const item = stack.pop();
    if (item.row === null) item.row = rows++;
    const move = moveOf(item.node, width, height);
    if (move && move.point !== -1) item.count = nextMoveNumber(item.node, item.count);
    columns = Math.max(columns, item.col + 1);
    items.push(item);
    for (let index = item.node.children.length - 1; index >= 0; index--) {
      stack.push({ node: item.node.children[index], col: item.col + 1, row: index === 0 ? item.row : null, parent: item, count: item.count });
    }
  }
  return { items, rows, columns };
}

export function namedNodes(root) {
  return treeLayout(root).items.flatMap(({ node, count, row }) => {
    const name = node.props.N?.[0]?.trim();
    return name ? [{ id: node.id, name, count, row }] : [];
  });
}

export class Game {
  constructor(root = newGame(), current = root.id, choices = []) {
    reserveNodeIds([root]);
    this.root = root;
    this.current = current;
    this.choices = new Map(choices);
    this.undoStack = [];
    this.redoStack = [];
    this.revision = 0;
    this.reindex();
  }

  reindex() {
    this.nodes = new Map();
    this.parents = new Map();
    const stack = [this.root];
    while (stack.length) {
      const node = stack.pop();
      this.nodes.set(node.id, node);
      for (const child of node.children) {
        this.parents.set(child.id, node);
        stack.push(child);
      }
    }
    if (!this.nodes.has(this.current)) this.current = this.root.id;
    this.size = boardSize(this.root);
    this.positions = new Map();
    this.positionHashes = new Map();
    this.selectedLine = undefined;
    this.selectedIds = undefined;
  }

  get node() { return this.nodes.get(this.current); }
  get parent() { return this.parents.get(this.current); }

  inheritedProperty(key) {
    for (let node = this.node; node; node = this.parents.get(node.id)) {
      if (Object.hasOwn(node.props, key)) return node.props[key];
    }
  }

  timing(color) {
    const code = colorCode(color);
    for (let node = this.node; node; node = this.parents.get(node.id)) {
      const { props } = node;
      const seconds = props[code + 'L']?.[0];
      const overtime = props['O' + code]?.[0];
      if (seconds !== undefined || overtime !== undefined) return { seconds, overtime };
    }
    const mainTime = this.line().find(node => node.props.TM)?.props.TM[0];
    return mainTime === undefined ? {} : { seconds: mainTime };
  }

  moveAt(point) {
    const line = this.line();
    const index = line.indexOf(this.node);
    const { width, height } = this.size;
    const matches = node => moveOf(node, width, height)?.point === point;
    // Prefer the move that placed the stone still visible at this intersection.
    const placed = this.position().placed[point];
    if (placed) return line.slice(0, index + 1).findLast(node =>
      matches(node) && this.position(node.id).moveCount === placed);
    return line.slice(index + 1).find(matches) ?? line.slice(0, index + 1).findLast(matches);
  }

  path(id = this.current) {
    const nodes = [];
    for (let node = this.nodes.get(id); node; node = this.parents.get(node.id)) nodes.push(node);
    return nodes.reverse();
  }

  line(id = this.current) {
    if (id === this.current && this.selectedLine) return this.selectedLine;
    const path = this.path(id);
    let node = path.at(-1);
    if (!node) return path;
    while ((node = this.successor(node))) path.push(node);
    if (id === this.current) {
      this.selectedLine = path;
      this.selectedIds = new Set(path.map(node => node.id));
    }
    return path;
  }

  successor(node = this.node) {
    return node.children.find(child => child.id === this.choices.get(node.id)) ?? node.children[0];
  }

  jump(id) {
    if (!this.nodes.has(id)) return;
    if (!this.selectedIds?.has(id)) {
      for (let node = this.nodes.get(id); node && !this.selectedIds?.has(node.id);) {
        const parent = this.parents.get(node.id);
        if (parent?.children.length > 1) this.choices.set(parent.id, node.id);
        node = parent;
      }
      this.selectedLine = undefined;
      this.selectedIds = undefined;
    }
    this.current = id;
  }

  navigate(step) {
    if (Math.abs(step) <= 1) {
      const target = step < 0 ? this.parent : step > 0 ? this.successor() : this.node;
      if (target) this.current = target.id;
      return;
    }
    const line = this.line();
    let target = line.findIndex(node => node.id === this.current);
    const direction = Math.sign(step);
    for (let remaining = Math.abs(step); remaining && target + direction >= 0 && target + direction < line.length;) {
      const candidate = directionNode(line, target, direction);
      target += direction;
      if (candidate.props.B || candidate.props.W) remaining--;
    }
    this.jump(line[target].id);
  }

  jumpMove(number) {
    const { width, height } = this.size;
    let displayed = 0;
    let target;
    for (const node of this.line()) {
      const move = moveOf(node, width, height);
      if (!move || move.point === -1) continue;
      displayed = nextMoveNumber(node, displayed);
      if (displayed !== number) continue;
      target ??= node;
      if (node.id === this.current) return true;
    }
    if (number === 0) target ??= this.root;
    if (!target) return false;
    this.jump(target.id);
    return true;
  }

  vary(direction) {
    const group = this.variationGroup();
    if (!group) return;
    const { nodes, current } = group;
    const index = nodes.indexOf(current);
    this.jump(nodes[(index + direction + nodes.length) % nodes.length].id);
  }

  variationGroup() {
    if (this.parent?.children.length > 1) return { nodes: this.parent.children, current: this.node };
    if (this.node.children.length > 1) return { nodes: this.node.children, current: this.successor() };
    for (let node = this.parent; node; node = this.parents.get(node.id)) {
      const siblings = this.parents.get(node.id)?.children;
      if (siblings?.length > 1) return { nodes: siblings, current: node };
    }
  }

  snapshot() { return { root: this.root, current: this.current, choices: [...this.choices] }; }

  edit(change) {
    const before = { ...this.snapshot(), root: copyBranch(this.root, false) };
    if (change() === false) return false;
    this.undoStack.push(before);
    if (this.undoStack.length > 60) this.undoStack.shift();
    this.redoStack.length = 0;
    this.revision++;
    this.reindex();
    this.jump(this.current);
    return true;
  }

  restore(from, to) {
    const snapshot = from.pop();
    if (!snapshot) return false;
    to.push(this.snapshot());
    this.root = snapshot.root;
    this.current = snapshot.current;
    this.choices = new Map(snapshot.choices);
    this.revision++;
    this.reindex();
    return true;
  }

  undo() { return this.restore(this.undoStack, this.redoStack); }
  redo() { return this.restore(this.redoStack, this.undoStack); }

  position(id = this.current) {
    const trail = [];
    let node = this.nodes.get(id);
    while (node && !this.positions.has(node.id)) {
      trail.push(node);
      node = this.parents.get(node.id);
    }
    const { width, height } = this.size;
    let position = this.positions.get(node?.id) ?? emptyPosition(width, height, +this.root.props.HA?.[0] > 1 ? WHITE : BLACK);
    while (trail.length) {
      const item = trail.pop();
      position = applyNode(position, item);
      this.positions.set(item.id, position);
    }
    return position;
  }

  entry(position, point, options) {
    const code = colorCode(position.next);
    const { width, height } = this.size;
    const existing = this.node.children.find(child => {
      const move = moveOf(child, width, height);
      return move?.color === position.next && move.point === point;
    });
    if (existing) {
      this.jump(existing.id);
      return {};
    }
    const result = play(position, point, position.next, options);
    if (result.error) return result;
    this.addBranch(makeNode({ [code]: [writePoint(point, width)] }), false);
    return result;
  }

  addBranch(node, clone = true, parent = this.node) {
    this.edit(() => {
      const child = clone ? copyBranch(node) : node;
      parent.children.push(child);
      this.current = child.id;
    });
  }

  addRootVariation(branch, inheritedProps) {
    this.edit(() => {
      const original = this.root;
      const root = makeNode();
      for (const key of inheritedProps) {
        if (!original.props[key]) continue;
        root.props[key] = original.props[key];
        delete original.props[key];
        if (original.raw?.[key]) {
          (root.raw ??= {})[key] = original.raw[key];
          delete original.raw[key];
        }
      }
      root.children.push(original, branch);
      this.root = root;
      this.current = branch.id;
    });
  }

  pasteBranch(node, options) {
    const error = continuationError([node], this.position(), options, true);
    if (error) return 'Cannot paste branch. ' + error;
    this.addBranch(node);
  }

  removeNode(options) {
    const { parent, node } = this;
    if (!parent) return 'The game root cannot be removed.';
    const error = continuationError(node.children, this.position(parent.id), options);
    if (error) return 'Cannot remove node and keep its continuation. ' + error;
    const selected = this.successor(node);
    this.edit(() => {
      const index = parent.children.indexOf(node);
      parent.children = parent.children.slice(0, index).concat(node.children, parent.children.slice(index + 1));
      this.choices.delete(node.id);
      this.choices.delete(parent.id);
      this.current = selected?.id ?? parent.id;
    });
  }

  removeBranch() {
    const parent = this.parent;
    if (!parent) return false;
    return this.edit(() => {
      parent.children.splice(parent.children.indexOf(this.node), 1);
      this.current = parent.id;
    });
  }

  moveBranch(direction) {
    const siblings = this.parent?.children;
    if (!siblings) return false;
    const index = siblings.indexOf(this.node);
    const target = index + direction;
    if (target < 0 || target >= siblings.length) return false;
    return this.edit(() => { [siblings[index], siblings[target]] = [siblings[target], siblings[index]]; });
  }

  promote() {
    const path = this.path();
    if (!path.some((node, index) => index && path[index - 1].children[0] !== node)) return false;
    return this.edit(() => {
      for (let i = 1; i < path.length; i++) {
        const siblings = path[i - 1].children;
        siblings.splice(siblings.indexOf(path[i]), 1);
        siblings.unshift(path[i]);
      }
    });
  }

  setProperties(id, changes) {
    const node = this.nodes.get(id);
    const entries = Object.entries(changes).filter(([key, values]) => {
      const old = node.props[key];
      return (old?.length ?? 0) !== (values?.length ?? 0) || old?.some((value, i) => value !== values[i]);
    });
    if (!entries.length) return false;
    return this.edit(() => {
      for (const [key, values] of entries) {
        if (values?.length) node.props[key] = values;
        else delete node.props[key];
        if (node.raw) delete node.raw[key];
      }
    });
  }

  setup(property, point) {
    const { width, height } = this.size;
    const { node } = this;
    if (node.props.B || node.props.W) {
      this.addBranch(makeNode({ [property]: [writePoint(point, width)] }), false);
      return;
    }
    const changes = {};
    for (const key of ['AB', 'AW', 'AE']) {
      const original = expandPoints(node.props[key], width, height);
      const points = property === key ? [...original] : original.filter(p => p !== point);
      if (property === key && !original.includes(point)) points.push(point);
      if (points.length !== original.length) changes[key] = points.length ? points.map(p => writePoint(p, width)) : undefined;
    }
    this.setProperties(node.id, changes);
  }

  setPlayer(color) {
    if (this.node.props.B || this.node.props.W) this.addBranch(makeNode({ PL: [color] }), false);
    else this.setProperties(this.current, { PL: [color] });
  }
}

function directionNode(line, index, direction) {
  return line[direction < 0 ? index : index + 1];
}

// Hash each position-changing node once. Node IDs and cosmetic SGF properties
// are excluded so signatures remain stable across serialization and edits.
const hashSeed = [2166136261, 0x9e3779b9];
function extendHash(seed, value) {
  let [a, b] = seed;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    a = Math.imul(a ^ code, 16777619);
    b = Math.imul(b ^ code, 1597334677);
  }
  return [a, b];
}

function positionHash(game, node) {
  const trail = [];
  while (node && !game.positionHashes.has(node.id)) {
    trail.push(node);
    node = game.parents.get(node.id);
  }
  let hash = node ? game.positionHashes.get(node.id) :
    extendHash(hashSeed, JSON.stringify([game.size, game.root.props.HA?.[0]]));
  for (let index = trail.length - 1; index >= 0; index--) {
    const { id, props } = trail[index];
    if (hasSetup(props) || props.B || props.W) {
      hash = extendHash(hash, JSON.stringify([props.AB, props.AW, props.AE, props.PL, props.B, props.W]));
    }
    game.positionHashes.set(id, hash);
  }
  return hash;
}

export function positionSignature(game, node, config = {}, before = false) {
  const { props } = node;
  const hash = before
    ? extendHash(positionHash(game, game.parents.get(node.id)),
      JSON.stringify(['before', props.AB, props.AW, props.AE, props.PL, props.B ? 'B' : props.W ? 'W' : '']))
    : positionHash(game, node);
  return extendHash(hash, JSON.stringify([config.rules ?? game.root.props.RU?.[0], config.komi ?? game.root.props.KM?.[0]]))
    .map(value => (value >>> 0).toString(16).padStart(8, '0')).join('');
}
