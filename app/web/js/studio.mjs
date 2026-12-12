import { $, element, field, dialog, download, toast } from './ui.mjs';
import { parseSgf, parseSgfBytes, serializeSgf, copyBranch, makeNode, resultWarning, gameResultWarning } from './sgf.mjs';
import { Game, newGame, namedNodes, gameInfoNode } from './game.mjs';
import { renderTree } from './game-tree.mjs';
import { graphHeightLimits } from './layout.mjs';
import { renderReview } from './review-panel.mjs';
import { candidatesFor, pvStones, pvBranch } from './analysis-board.mjs';
import { fixedHandicap, toGtp, expandPoints, writePoint } from './coordinates.mjs';
import { BLACK, WHITE, colorCode, colorName, opposite, moveOf, ruleOptions, emptyPosition, applySetup, gameRules } from './rules.mjs';
import { calculateScore, influenceEstimate, toggleDead } from './scoring.mjs';
import { annotationChanges, annotationFields, clockDisplay, isFlagAnnotation, labelsAt, markupProperties, moveAnnotations, positionAnnotations, variationMarkers } from './editing.mjs';
import { boardDescription, boardGeometry, boardSvg, canvasSurface, drawBoard } from './board.mjs';
import { api } from './engine.mjs';
import { PandanetView } from './pandanet.mjs';
import { OgsView } from './ogs-view.mjs';
import { PlayOkView } from './playok-view.mjs';
import { setupProviders, additionalServers } from './providers.mjs';
import { readGameFile } from './tygem.mjs';
import { KgsView } from './kgs-view.mjs';
import { runAutomatch, serverNames } from './automatch.mjs';
import { reviewBudget, analysisConfig, bestMoves, beforeMoveResult, appendReviewComments, biggestSwings, effectiveKomi, komiNotice } from './review.mjs';
import { Analysis } from './analysis-ui.mjs';
import { drawGraph, graphPositions, graphWinrate, graphX, lead, percent, swingChange } from './graph.mjs';
import { commitSession, committedGame, recoverSession, restoreSession, stageSession, withSessionLock } from './session.mjs';

const defaults = { theme: 'light', sound: true, coordinates: true, forceCoordinates: false, moveNumbers: 'none', lastN: 10,
  superko: false, visits: '', reviewSpeed: 'standard', candidateCount: 5, candidateLabels: 'winrate+visits', ownership: false, graphMode: 'winrate', saveReview: false, fallbackEncoding: '',
  treeCollapsed: false, treeHeight: 0, graphHeight: 0 };
const enginePaths = { katagoPath: 'KataGo executable', model: 'KataGo network', configPath: 'KataGo analysis config' };
const infoFields = {
  PB: 'Black player', PW: 'White player', BR: 'Black rank', WR: 'White rank', KM: 'Komi', HA: 'Handicap',
  RE: 'Result', DT: 'Date', EV: 'Event', RO: 'Round', PC: 'Place', RU: 'Rules', TM: 'Main time (seconds)',
  OT: 'Overtime', GN: 'Game name', SO: 'Source', AN: 'Annotator', US: 'Recorder', CP: 'Copyright', GC: 'Game comment',
};
const toolNames = {
  play: '', AB: 'Add Black', AW: 'Add White', AE: 'Erase', TR: 'Triangle', SQ: 'Square', CR: 'Circle', MA: 'Cross',
  letters: 'Letter label', numbers: 'Number label', SL: 'Selected', DD: 'Dim', AR: 'Arrow', LN: 'Line',
  TB: 'Black territory', TW: 'White territory',
};
const rulesChoices = ['Japanese', 'Chinese', 'Korean', 'AGA', 'Tromp-Taylor', 'New Zealand'].map(rule => [rule, rule]);

let session;
let restoreWarning;
let analysis;
try { session = await withSessionLock(() => restoreSession(localStorage)); }
catch (error) { restoreWarning = error; }
storageWarning(session?.warning ?? restoreWarning);
const owner = crypto.randomUUID();
const tabs = [];
for (const { id, version, contentVersion = version, game: item } of session?.records ?? []) {
  try {
    const { root, current, choices, ...metadata } = item;
    const tab = { id, contentVersion, ...metadata, game: new Game(root, current, choices) };
    tab.savedSgf = item.savedSgf === undefined ? tabContent(tab) : item.savedSgf;
    tab.persisted = tabState(tab);
    tabs.push(tab);
  } catch {}
}
if (!tabs.length) appendTab(newGame());
let active = Math.max(0, tabs.findIndex(tab => tab.id === session?.active));
const settings = { ...defaults, ...session?.settings };
let persistedSettings = { ...settings };
let persistedActive = session?.active;
const closedGames = new Map();
let stagedChange;
let inspector = 'comments';
let tool = 'play';
let pending = null;
let hover = null;
let keyboardPoint = null;
let scoring = false;
let scoreMethod = 'japanese';
let dead = new Set();
let neutral = new Set();
let branchClipboard = null;
let audio;
let frame;
let boardView;
let visible;
let textContext;
let storageTimer;
let textTimer;
let installing = false;
let dropDepth = 0;
let tabsKey = '';
let score;
let estimate;
let bestPreview = null;
const mobileReviews = new WeakSet();
const narrowScreen = matchMedia('(max-width: 650px)');

const currentTab = () => tabs[active];
const game = () => currentTab().game;
const graphMode = () => currentTab().graphMode ?? settings.graphMode;
const values = value => value === '' || value === undefined ? undefined : [String(value)];
const metadata = () => gameInfoNode(game().line()) ?? game().root;

function tabContent(tab) {
  const key = tab.game.revision + ':' + (analysis?.reviewVersion(tab.game) ?? 0);
  if (tab.contentRevision !== key) {
    tab.content = serializeSgf([analysis?.reviewRoot(tab.game) ?? tab.game.root], { utf8: true });
    tab.contentRevision = key;
  }
  return tab.content;
}

const isDirty = tab => tabContent(tab) !== tab.savedSgf;
const needsSaveWarning = tab => isDirty(tab) || tab.downloadedUnverified;
const downloadWarning = 'Downloaded copy may not have been saved';

function appendTab(root, filename = '', saved = true) {
  const tab = { id: crypto.randomUUID(), game: new Game(root), filename };
  tab.savedSgf = saved ? tabContent(tab) : null;
  tabs.push(tab);
}

function tabState(tab, reviewVersion = 0) {
  const metadata = { filename: tab.filename, path: tab.path, pathKey: tab.pathKey, sourcePathKey: tab.sourcePathKey,
    etag: tab.etag, downloadedUnverified: tab.downloadedUnverified, savedSgf: tab.savedSgf,
    reviewFocus: tab.reviewFocus, graphMode: tab.graphMode };
  return {
    metadata,
    revision: tab.game.revision,
    reviewVersion,
    cursor: JSON.stringify([tab.game.current, [...tab.game.choices]]),
  };
}

function sessionChange() {
  const games = [];
  const states = new Map();
  for (const tab of tabs) {
    const state = tabState(tab, analysis.reviewVersion(tab.game));
    const prior = tab.persisted;
    const contentChanged = !prior || state.revision !== prior.revision || state.reviewVersion !== prior.reviewVersion ||
      Object.keys(state.metadata).some(key => state.metadata[key] !== prior.metadata[key]);
    if (!contentChanged && state.cursor === tab.persisted.cursor) continue;
    const snapshot = tab.game.snapshot();
    snapshot.root = analysis.reviewRoot(tab.game);
    states.set(tab.id, state);
    games.push({ id: tab.id, expected: tab.contentVersion, version: crypto.randomUUID(), contentChanged,
      game: { ...state.metadata, ...snapshot, savedSgf: isDirty(tab) ? tab.savedSgf : undefined } });
  }
  const preferences = Object.fromEntries(Object.entries(settings).filter(([key, value]) => value !== persistedSettings[key]));
  const selected = currentTab().id;
  const change = { owner, updatedAt: Date.now(), games, closed: [...closedGames.values()],
    active: selected === persistedActive ? undefined : selected, settings: preferences };
  return { change, states };
}

function hasSessionChanges({ games, closed, active, settings }) {
  return games.length || closed.length || active !== undefined || Object.keys(settings).length;
}

function acceptSession({ change, states }, written) {
  for (const tab of tabs) {
    const state = states.get(tab.id);
    if (!state) continue;
    const record = written.get(tab.id);
    if (record) {
      if (record.id !== tab.id) toast('Saved both versions of the game edited in another browser tab.');
      ({ id: tab.id, contentVersion: tab.contentVersion } = record);
    }
    tab.persisted = state;
  }
  for (const { id } of change.closed) closedGames.delete(id);
  Object.assign(persistedSettings, change.settings);
  if (change.active) persistedActive = written.get(change.active)?.id ?? change.active;
}

function storageWarning(error) {
  const warning = $('storage-warning');
  warning.hidden = !error;
  if (!error) return;
  warning.textContent = error.name === 'QuotaExceededError'
    ? 'Session storage is full. Save your games to disk before closing GoBan Studio.'
    : 'Session autosave is unavailable. Save your games to disk before closing GoBan Studio.';
}

function saveSession() {
  clearTimeout(storageTimer);
  withSessionLock(() => {
    recoverSession(localStorage);
    if (stagedChange) {
      const written = new Map(stagedChange.change.games.map(({ id, version }) =>
        [id, committedGame(localStorage, id, version)]));
      acceptSession(stagedChange, written);
      stagedChange = undefined;
    }
    const next = sessionChange();
    if (hasSessionChanges(next.change)) acceptSession(next, commitSession(localStorage, next.change));
    storageWarning();
  }).catch(storageWarning);
}

function scheduleSave() {
  clearTimeout(storageTimer);
  storageTimer = setTimeout(saveSession, 160);
}

function repaint() {
  if (!frame) frame = requestAnimationFrame(render);
}

analysis = new Analysis(game, () => settings, repaint, item => {
  flushText();
  scheduleSave();
  if (mobileReviews.delete(item) && item === game() && narrowScreen.matches && inspector === 'review') {
    repaint();
    requestAnimationFrame(() => $('swing-list').scrollIntoView({ block: 'nearest' }));
  }
}, scheduleSave);
for (const tab of tabs) analysis.track(tab.game);
scheduleSave();

function clearEstimate() {
  if (estimate?.job) analysis.cancel(estimate.job);
  estimate = undefined;
}

function resetBoardInteraction() {
  clearEstimate();
  pending = hover = keyboardPoint = null;
  bestPreview = null;
  dead = new Set();
  neutral = new Set();
  $('board-tooltip').hidden = true;
}

function changed(from) {
  if (from !== game().current) resetBoardInteraction();
  bindText(game());
  analysis.sync();
  scheduleSave();
  repaint();
}

function activate(index) {
  if (index === active) return;
  flushText();
  active = index;
  scoring = false;
  resetBoardInteraction();
  changed(null);
}

function closeTab(index) {
  flushText();
  const tab = tabs[index];
  if (needsSaveWarning(tab) && !window.confirm(tab.downloadedUnverified
    ? downloadWarning + '. Close “' + tabTitle(tab) + '” anyway?'
    : 'Discard unsaved changes to “' + tabTitle(tab) + '”?')) return;
  analysis.stopReview('', tab.game);
  if (textContext?.game === tab.game) textContext = null;
  if (tab.contentVersion) closedGames.set(tab.id, { id: tab.id, expected: tab.contentVersion });
  const previous = currentTab();
  tabs.splice(index, 1);
  if (!tabs.length) appendTab(newGame());
  active = tabs.includes(previous) ? tabs.indexOf(previous) : Math.min(index, tabs.length - 1);
  if (previous !== currentTab()) {
    scoring = false;
    resetBoardInteraction();
  }
  changed(null);
  saveSession();
}

function shift(action) {
  flushText();
  const from = game().current;
  action();
  if (textContext?.revision !== game().revision) textContext = null;
  changed(from);
}

function flushText() {
  clearTimeout(textTimer);
  if (!textContext) return;
  const { game: previous, id } = textContext;
  if (!previous.nodes.has(id)) return;
  const comment = $('comment').value;
  const name = $('node-name').value;
  const old = previous.nodes.get(id).props;
  const changes = {};
  if ((old.C?.[0] ?? '') !== comment) changes.C = values(comment);
  if ((old.N?.[0] ?? '') !== name) changes.N = values(name);
  if (previous.setProperties(id, changes)) {
    textContext.revision = previous.revision;
    scheduleSave();
  }
}

function playSound() {
  if (!settings.sound || !globalThis.AudioContext) return;
  try {
    audio ??= new AudioContext();
    audio.resume().catch(() => {});
    const time = audio.currentTime;
    const tone = audio.createOscillator();
    const volume = audio.createGain();
    tone.type = 'triangle';
    tone.frequency.setValueAtTime(460, time);
    tone.frequency.exponentialRampToValueAtTime(118, time + .045);
    volume.gain.setValueAtTime(.12, time);
    volume.gain.exponentialRampToValueAtTime(.001, time + .064);
    tone.connect(volume).connect(audio.destination);
    tone.start();
    tone.stop(time + .065);
  } catch {}
}

function enterMove(point) {
  flushText();
  const from = game().current;
  const position = game().position();
  const { rules } = analysisConfig(game(), analysis.defaults);
  const result = game().entry(position, point, ruleOptions(rules, settings.superko));
  if (result.error) { toast(result.error); return; }
  if (point !== null) playSound();
  changed(from);
}

function chooseTool(next) {
  tool = next;
  scoring = false;
  resetBoardInteraction();
  repaint();
}

function applyMarkup(point, custom) {
  const item = game();
  const props = item.node.props;
  const { width, height } = item.size;
  const location = writePoint(point, width);
  if (tool === 'AR' || tool === 'LN') {
    if (pending === null) { pending = point; repaint(); return; }
    const start = writePoint(pending, width);
    pending = null;
    if (start === location) { repaint(); return; }
    const key = start + ':' + location;
    const reverse = location + ':' + start;
    const old = props[tool] ?? [];
    const next = old.filter(value => value !== key && !(tool === 'LN' && value === reverse));
    if (next.length === old.length) next.push(key);
    item.setProperties(item.current, { [tool]: next });
  } else if (tool === 'letters' || tool === 'numbers') {
    item.setProperties(item.current, { LB: labelsAt(props.LB ?? [], location, tool, custom) });
  } else {
    const next = {};
    const marks = ['TR', 'SQ', 'CR', 'MA', 'SL'];
    for (const key of marks.includes(tool) ? marks : [tool]) {
      const points = expandPoints(key === 'DD' ? item.inheritedProperty('DD') : props[key], width, height);
      if (points.includes(point)) {
        const remaining = points.filter(value => value !== point).map(value => writePoint(value, width));
        next[key] = key === 'DD' && !remaining.length ? [''] : remaining;
      }
      else if (key === tool) next[key] = [...points, point].map(value => writePoint(value, width));
    }
    item.setProperties(item.current, next);
  }
  changed(item.current);
}

function usePoint(point, { shiftKey = false, ctrlKey = false, metaKey = false } = {}) {
  if (point === null) return;
  if (bestPreview) {
    exploreVariation(bestPreview, true);
    return;
  }
  const item = game();
  const modified = ctrlKey || metaKey;
  if (scoring) {
    const position = item.position();
    if (position.stones[point]) {
      if (!shiftKey || dead.has(point)) {
        dead = toggleDead(position, dead, point);
        neutral.clear();
      }
    } else if (scoreMethod === 'japanese') {
      const region = score?.regions[point];
      if (region >= 0) {
        if (neutral.has(region)) neutral.delete(region);
        else neutral.add(region);
      }
    }
    repaint();
  } else if (tool === 'play') {
    if (modified && shiftKey) {
      shift(() => item.setPlayer(colorCode(opposite(item.position().next))));
      return;
    }
    if (shiftKey) {
      const target = item.moveAt(point);
      if (target) shift(() => item.jump(target.id));
      return;
    }
    if (modified) return;
    const candidate = visible?.position === item.position() && visible.candidates.find(candidate => candidate.point === point);
    if (candidate) { exploreVariation(candidate); return; }
    const style = Number(item.root.props.ST?.[0]) || 0;
    const markers = variationMarkers(item, style).filter(marker => marker.point === point);
    const marker = markers.find(marker => marker.color === item.position().next) ?? markers[0];
    if (marker) shift(() => item.jump(marker.id));
    else enterMove(point);
  } else if (['AB', 'AW', 'AE'].includes(tool)) {
    const property = modified || tool === 'AE' ? 'AE' : shiftKey ? 'AW' : tool;
    shift(() => item.setup(property, point));
  } else {
    flushText();
    if (shiftKey && tool === 'letters') {
      const existing = item.node.props.LB?.find(value => value.startsWith(writePoint(point, item.size.width) + ':'));
      dialog('Intersection label', [field('Label', 'label', { value: existing?.slice(3) })], 'Apply label',
        data => applyMarkup(point, data.label));
    } else if (shiftKey && tool === 'numbers') {
      const position = item.position();
      if (position.placed[point]) applyMarkup(point, String(position.numbers[point]));
    } else applyMarkup(point);
  }
}

function fitBoard(position) {
  const stage = $('board-stage');
  const rect = stage.getBoundingClientRect();
  const style = getComputedStyle(stage);
  const w = Math.max(1, rect.width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight));
  const h = Math.max(1, rect.height - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom));
  const margin = settings.coordinates ? 2.05 : 1.35;
  const ratio = (position.width - 1 + margin) / (position.height - 1 + margin);
  return { width: Math.min(w, h * ratio), height: Math.min(h, w / ratio) };
}

function drawCurrentBoard() {
  if (!visible) return;
  const { position: actual, result, variations, candidates, snapshot } = visible;
  const item = game();
  const preview = bestPreview?.id === item.current ? bestPreview : null;
  const parent = item.parent;
  const before = preview ? parent ? item.position(parent.id) : emptyPosition(actual.width, actual.height) : null;
  const position = preview ? { ...applySetup(before, item.node.props), next: preview.color } : actual;
  const point = hover ?? keyboardPoint;
  const candidate = !preview && !scoring && point !== null ? candidates.find(item => item.point === point) : undefined;
  const options = ruleOptions(analysisConfig(game(), analysis.defaults).rules, settings.superko);
  const pv = preview ? pvStones(preview.pv, position, options) : candidate ? pvStones(candidate.pv, position, options) : [];
  boardView = {
    position, settings, node: preview ? { props: {} } : item.node,
    dim: preview ? undefined : item.inheritedProperty('DD'), variation: scoring || preview ? [] : variations, pv,
    candidates: scoring || preview ? [] : candidates, ownership: !scoring && !preview ? estimate?.ownership ?? (settings.ownership ? result?.ownership : undefined) : undefined,
    dead: scoring ? dead : undefined, score: scoring ? score : undefined,
    hover: !scoring && !preview && point !== null && ['play', 'AB', 'AW'].includes(tool) ?
      { point, color: tool === 'AB' ? BLACK : tool === 'AW' ? WHITE : position.next } : undefined,
    pending, cursor: keyboardPoint, special: scoring || preview ? undefined : snapshot.major.find(item => item.id === game().current),
  };
  const { width, height } = fitBoard(position);
  const canvas = $('board');
  canvas.style.width = width + 'px';
  canvas.style.height = height + 'px';
  drawBoard(boardView, width, height, canvasSurface(canvas, width, height));
  canvas.setAttribute('aria-label', boardDescription(position));
  const tip = $('board-tooltip');
  tip.hidden = !candidate;
  if (candidate) {
    const [x, y] = boardGeometry(position.width, position.height, width, height, settings.coordinates).xy(point);
    tip.textContent = candidate.move + ' · ' + colorName(position.next) + ' ' + candidate.rate +
      '\n' + candidate.visits + ' visits · ' + candidate.score + ' · ' + candidate.loss.toFixed(1) + ' pts lost\n' + (candidate.pv ?? []).slice(0, 8).join(' ');
    placeTooltip(tip, x, y, width, height);
  }
}

function placeTooltip(tip, x, y, width, height) {
  tip.style.left = Math.max(3, Math.min(width - tip.offsetWidth - 3, x + 11)) + 'px';
  tip.style.top = Math.max(3, Math.min(height - tip.offsetHeight - 3, y > tip.offsetHeight + 13 ? y - tip.offsetHeight - 7 : y + 10)) + 'px';
}
function tabTitle(tab) {
  const props = tab.game.line().find(node => node.props.GN || node.props.PB || node.props.PW)?.props;
  return props?.GN?.[0] || (props?.PB || props?.PW ? (props.PB?.[0] || 'Black') + ' vs ' + (props.PW?.[0] || 'White') : tab.filename.replace(/\.sgfs?$/i, '') || 'Untitled game');
}

function renderTabs() {
  const titles = tabs.map(tab => tabTitle(tab) + (needsSaveWarning(tab) ? ' •' : ''));
  const key = JSON.stringify([active, titles, tabs.map(tab => tab.id)]);
  if (key === tabsKey) return;
  tabsKey = key;
  const focusedGame = document.activeElement?.dataset.gameId;
  $('tabs').replaceChildren(...tabs.map((tab, i) => {
    const button = element('button', { role: 'tab', id: 'game-tab-' + i, 'aria-controls': 'board-panel', 'aria-selected': String(active === i), tabindex: active === i ? '0' : '-1',
      title: titles[i], 'data-game-id': tab.id }, titles[i]);
    button.addEventListener('click', () => activate(i));
    button.addEventListener('keydown', event => {
      const step = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
      if (step) {
        event.preventDefault();
        event.stopPropagation();
        const target = (i + step + tabs.length) % tabs.length;
        activate(target);
        renderTabs();
        $('game-tab-' + target).focus();
      }
    });
    const close = element('button', { class: 'close-tab', title: 'Close ' + titles[i], 'aria-label': 'Close ' + titles[i] }, '×');
    close.addEventListener('click', () => closeTab(i));
    const container = element('div', { class: 'game-tab' + (active === i ? ' active' : '') });
    container.append(button, close);
    return container;
  }));
  if (focusedGame) {
    const retained = [...$('tabs').querySelectorAll('[data-game-id]')].find(button => button.dataset.gameId === focusedGame);
    (retained ?? $('game-tab-' + active)).focus({ preventScroll: true });
  }
  const strip = $('tabs');
  const bounds = strip.getBoundingClientRect();
  const selected = $('game-tab-' + active).parentElement.getBoundingClientRect();
  if (selected.left < bounds.left) strip.scrollLeft += selected.left - bounds.left;
  else if (selected.right > bounds.right) strip.scrollLeft += selected.right - bounds.right;
  $('board-panel').setAttribute('aria-labelledby', 'game-tab-' + active);
}

function bindText(item) {
  if (textContext?.game !== item || textContext.id !== item.current || textContext.revision !== item.revision) {
    $('comment').value = item.node.props.C?.[0] ?? '';
    $('node-name').value = item.node.props.N?.[0] ?? '';
    textContext = { game: item, id: item.current, revision: item.revision };
  }
}

function renderInspector(item, snapshot) {
  for (const name of ['comments', 'review']) {
    $(name + '-tab').setAttribute('aria-selected', String(inspector === name));
    $(name + '-panel').hidden = inspector !== name;
  }
  bindText(item);
  $('annotation-summary').textContent = Object.entries(annotationFields).filter(([key]) => item.node.props[key]).map(([, title]) => title).join(' · ');
  renderReview(item, snapshot, {
    tabId: currentTab().id,
    ready: analysis.canReview,
    previewId: bestPreview?.id,
    focus: currentTab().reviewFocus,
    onJump: id => {
      bestPreview = null;
      shift(() => item.jump(id));
    },
    onPreview: swing => showBestMove(item, swing, visible.snapshot.results),
  });
}

function showBestMove(item, swing, results) {
  if (bestPreview?.id === swing.id) { bestPreview = null; repaint(); return; }
  const node = item.nodes.get(swing.id);
  const best = bestMoves(beforeMoveResult(item, node, results))[0];
  if (!best) return;
  shift(() => item.jump(swing.id));
  scoring = false;
  bestPreview = { id: swing.id, color: swing.color, move: best.move, pv: best.pv?.length ? best.pv : [best.move] };
  repaint();
}

function exploreVariation(candidate, beforeMove = false) {
  const item = game();
  const parent = beforeMove ? item.parent : item.node;
  const base = parent ? item.position(parent.id) : emptyPosition(item.size.width, item.size.height);
  const setup = {};
  const setupProperties = ['AB', 'AW', 'AE', 'PL'];
  if (beforeMove) {
    for (const key of setupProperties) if (item.node.props[key]) setup[key] = item.node.props[key];
    if (applySetup(base, setup).next !== candidate.color) setup.PL = [colorCode(candidate.color)];
  }
  const options = ruleOptions(analysisConfig(item, analysis.defaults).rules, settings.superko);
  const pv = candidate.pv?.length ? candidate.pv : [candidate.move];
  const branch = pvBranch(pv, applySetup(base, setup), options);
  if (branch.error) { toast(branch.error); return; }
  if (!parent) {
    shift(() => item.addRootVariation(branch.root,
      [...Object.keys(infoFields), ...setupProperties, 'FF', 'GM', 'CA', 'AP', 'SZ', 'ST']));
    return;
  }
  const root = Object.keys(setup).length ? makeNode(setup) : branch.root;
  if (root !== branch.root) root.children.push(branch.root);
  shift(() => {
    item.addBranch(root, false, parent);
    item.jump(branch.root.id);
  });
}

function renderEngine(snapshot, result) {
  const status = analysis.status;
  const state = status?.engine ?? 'offline';
  const indicator = $('engine-status');
  indicator.dataset.state = state;
  indicator.lastElementChild.textContent = {
    offline: 'KataGo offline', missing: 'KataGo missing', starting: 'KataGo starting', ready: analysis.online ? 'KataGo ready' : 'Connecting to KataGo', error: 'KataGo error',
  }[state] ?? 'KataGo offline';
  const backend = { opencl: 'OpenCL', cuda: 'CUDA', cpu: 'CPU', eigen: 'Eigen', metal: 'Metal' }[status?.backend];
  indicator.title = [status?.message, status?.katagoVersion, backend, status?.model].filter(Boolean).join(' · ');
  const setup = status?.setup;
  $('install').hidden = state !== 'missing';
  $('install').disabled = Boolean(setup?.running || installing);
  $('install').textContent = setup?.running || installing ? 'Installing…' : 'Install KataGo';
  $('engine-error').hidden = state !== 'error';
  $('engine-error-message').textContent = state === 'error'
    ? (status.message || 'KataGo could not start.') + ' Check custom paths in Settings or repair the managed installation.' : '';
  $('repair-engine').disabled = Boolean(setup?.running || installing);
  const progress = $('setup-progress');
  progress.hidden = !setup?.running && !installing;
  progress.firstElementChild.value = setup?.progress ?? 0;
  progress.lastElementChild.textContent = setup?.stage ?? 'Starting installation…';
  $('live').disabled = !analysis.ready && !analysis.live;
  $('live').textContent = analysis.live ? 'Stop analysis' : 'Start analysis';
  $('live').setAttribute('aria-pressed', String(analysis.live));
  const reviewing = snapshot.reviewing;
  $('review').disabled = !analysis.canReview && !reviewing;
  $('review').textContent = reviewing ? 'Stop review' : state === 'starting' ? 'Queue review' : 'Review game';
  const notice = $('analysis-notice');
  notice.textContent = komiNotice(analysisConfig(game(), analysis.defaults).komi) || snapshot.record?.notice || '';
  notice.hidden = !notice.textContent;
  $('ownership').setAttribute('aria-pressed', String(settings.ownership));
  $('graph-mode').value = graphMode();
  const rate = result?.rootInfo?.winrate;
  $('winrate-bar').firstElementChild.style.width = (Number.isFinite(rate) ? Math.min(100, Math.max(0, rate * 100)) : 50) + '%';
  $('black-winrate').textContent = percent(rate);
  $('white-winrate').textContent = Number.isFinite(rate) ? percent(1 - rate) : '—';
  const scoreLead = lead(result?.rootInfo?.scoreLead);
  $('lead-label').textContent = scoreLead;
  $('lead-label').setAttribute('aria-label', 'Score lead: ' + scoreLead);
  $('lead-label').title = 'Score lead';
  const pass = document.querySelector('[data-action="pass"]');
  const passCandidate = visible.candidates.find(candidate => candidate.point === null);
  pass.title = passCandidate ? 'KataGo candidate · ' + passCandidate.rate + ' · ' + passCandidate.visits + ' visits · ' + passCandidate.score + ' (P)' : 'Pass (P)';
  pass.classList.toggle('pass-candidate', Boolean(passCandidate));
  $('explore-variation').hidden = !bestPreview && !passCandidate;
  $('explore-variation').title = bestPreview ? 'Explore the best variation' : 'Explore the continuation after passing';
  $('graph-empty').hidden = visible.line.some(node => snapshot.results.has(node.id));
  $('graph-empty').textContent = analysis.ready ? 'Start analysis or review the game.' : 'Win rate and score lead appear when KataGo is available.';
  $('graph-fork').hidden = snapshot.branch === undefined;
}

function render() {
  frame = null;
  const item = game();
  const position = item.position();
  const line = item.line();
  if (estimate && estimate.position !== position) clearEstimate();
  const snapshot = analysis.snapshot(item, line);
  const focus = currentTab().reviewFocus ?? '';
  $('review-focus').value = focus;
  const speed = $('review-speed');
  const budget = reviewBudget(settings, analysis.defaults);
  speed.disabled = snapshot.reviewing;
  speed.value = snapshot.reviewing ? snapshot.record.speed : settings.reviewSpeed;
  for (const option of speed.options) {
    const visits = snapshot.reviewing && option.selected ? snapshot.record.visits : budget[option.value];
    const label = (option.value === 'quick' ? 'Quick' : 'Standard') + ' · ' + visits + (visits === 1 ? ' visit' : ' visits');
    if (option.textContent !== label) option.textContent = label;
  }
  if (focus) {
    snapshot.major = biggestSwings([...snapshot.swings.values()].filter(move => colorCode(move.color) === focus && move.loss > 0));
  }
  const result = (analysis.live ? analysis.results(item).get(item.current) : undefined) ?? snapshot.results.get(item.current);
  const style = Number(item.root.props.ST?.[0]) || 0;
  const activeCandidates = (analysis.live || inspector === 'review') && !bestPreview && !scoring && tool === 'play' &&
    result?.moveInfos?.some(move => Number.isFinite(move.winrate));
  const { points, byId } = graphPositions(snapshot.line, item.size);
  const graphBranch = byId.get(snapshot.branch);
  visible = { position, line: points, graphBranch, snapshot, result, variations: variationMarkers(item, style), candidates: activeCandidates ? candidatesFor(result, position, settings.candidateCount) : [] };

  document.documentElement.dataset.theme = settings.theme;
  const treeToggle = $('toggle-tree');
  treeToggle.setAttribute('aria-expanded', String(!settings.treeCollapsed));
  treeToggle.textContent = settings.treeCollapsed ? 'Show tree' : 'Hide tree';
  $('tree-scroll').hidden = settings.treeCollapsed;
  treeToggle.closest('.sidebar').dataset.treeCollapsed = String(settings.treeCollapsed);
  $('tree-splitter').hidden = settings.treeCollapsed;
  renderTabs();
  $('save-warning').hidden = !currentTab().downloadedUnverified;
  const info = metadata().props;
  for (const [color, suffix] of [[BLACK, 'black'], [WHITE, 'white']]) {
    $(suffix + '-name').textContent = info['P' + colorCode(color)]?.[0]?.trim() || colorName(color);
    const rank = $(suffix + '-rank');
    rank.textContent = info[colorCode(color) + 'R']?.[0]?.trim() || '';
    rank.hidden = !rank.textContent;
    $('' + suffix + '-captures').textContent = position.captures[color];
    const timing = item.timing(color);
    const clock = $(suffix + '-time');
    clock.textContent = clockDisplay(timing);
    clock.hidden = !clock.textContent;
    clock.title = [timing.seconds === undefined ? '' : timing.seconds + ' seconds left',
      timing.overtime === undefined ? '' : timing.overtime + ' overtime moves left'].filter(Boolean).join(' · ');
  }
  $('move-label').textContent = position.moveCount ? 'Move ' + position.moveNumber + (position.pass ? ' · Pass' : position.last !== null ? ' · ' + toGtp(position.last, position.width, position.height) : '') : 'Start';
  const swing = snapshot.major.find(entry => entry.id === item.current);
  $('move-label').classList.toggle('review-mark', Boolean(swing));
  $('move-label').title = swing ? swingChange(swing) + ' · AI ' + (swing.best ?? '—') : '';
  $('board-size').textContent = position.width + ' × ' + position.height;
  $('turn-label').replaceChildren(element('i', { class: 'stone ' + colorName(position.next).toLowerCase(), 'aria-hidden': 'true' }),
    document.createTextNode(colorName(position.next) + ' to play'));
  const toolStatus = $('tool-status');
  toolStatus.textContent = bestPreview ? 'AI best before move ' + position.moveNumber + ' · ' + bestPreview.move :
    scoring ? scoreMethod === 'japanese' ? 'Select dead groups or neutral territory' : 'Select dead groups' :
    pending !== null ? toolNames[tool] + ' · select endpoint' : toolNames[tool];
  toolStatus.title = toolStatus.textContent;
  $('jump-number').textContent = position.moveNumber;
  $('estimate-status').hidden = !estimate;
  if (estimate) $('estimate-status').textContent = lead(estimate.scoreLead) + ' · ' + estimate.source;
  document.querySelector('[data-action="estimate-score"]').setAttribute('aria-pressed', String(Boolean(estimate)));
  $('score-panel').hidden = !scoring;
  if (scoring) {
    score = calculateScore(position, dead, scoreMethod, analysisConfig(item, analysis.defaults).komi, neutral);
    $('score-method').value = scoreMethod;
    $('score-result').textContent = 'B ' + score.totals[BLACK] + ' · W ' + score.totals[WHITE] + ' · ' + (score.result === '0' ? 'Draw' : score.result);
  }
  document.querySelector('[data-action="score"]').setAttribute('aria-pressed', String(scoring));
  for (const button of document.querySelectorAll('[data-tool]')) button.setAttribute('aria-pressed', String(!scoring && button.dataset.tool === tool));
  $('markup').value = !scoring && !['play', 'AB', 'AW', 'AE'].includes(tool) ? tool : '';
  const siblings = item.parent?.children ?? [];
  const index = siblings.indexOf(item.node);
  const hasVariation = Boolean(item.variationGroup());
  const disabled = {
    first: !item.parent, previous: !item.parent, minus10: !item.parent, next: !item.node.children.length, plus10: !item.node.children.length, last: !item.node.children.length,
    'prev-var': !hasVariation, 'next-var': !hasVariation,
    'variation-up': index <= 0, 'variation-down': index < 0 || index === siblings.length - 1,
    'delete-branch': !item.parent, 'remove-node': !item.parent, 'cut-branch': !item.parent, 'copy-branch': !item.parent,
    'paste-branch': !branchClipboard || branchClipboard.width !== position.width || branchClipboard.height !== position.height,
    undo: !item.undoStack.length, redo: !item.redoStack.length,
  };
  for (const [action, unavailable] of Object.entries(disabled)) document.querySelector('[data-action="' + action + '"]').disabled = unavailable;
  renderEngine(snapshot, result);
  renderGraphHeight();
  renderTree(item, line, snapshot, currentTab().id, id => shift(() => item.jump(id)));
  renderTreeHeight();
  renderInspector(item, snapshot);
  drawCurrentBoard();
  drawGraph($('graph'), points, snapshot.results, byId.get(item.current), graphMode(), snapshot.swings,
    new Set(snapshot.major.map(swing => swing.id)), graphBranch);
}
function addGames(roots, filename = '', disk) {
  flushText();
  const first = tabs.length;
  for (const [index, root] of roots.entries()) {
    const base = filename.replace(/\.sgfs?$/i, '');
    appendTab(root, roots.length > 1 && base ? base + ' (' + (index + 1) + ').sgf' : filename);
  }
  if (disk) {
    if (roots.length === 1) {
      const { path, pathKey, etag } = disk;
      Object.assign(tabs[first], { path, pathKey, etag });
    } else {
      for (let i = first; i < tabs.length; i++) tabs[i].sourcePathKey = disk.pathKey;
    }
  }
  activate(first);
  chooseTool('play');
  toast(gameResultWarning(roots) || (roots.length === 1 ? 'Game opened' : roots.length + ' games opened'));
}

async function loadFiles(files) {
  for (const file of files) {
    try {
      const { roots, filename } = await readGameFile(file, settings);
      addGames(roots, filename);
    }
    catch (error) { toast(file.name + ' · ' + error.message); }
  }
}

function importSgf(bytes) {
  return parseSgfBytes(bytes, { fallbackEncoding: settings.fallbackEncoding });
}

function importResponse(result) {
  if (typeof result?.base64 !== 'string') throw new Error('The server did not return an SGF file.');
  return importSgf(Uint8Array.from(atob(result.base64), character => character.charCodeAt(0)));
}

async function openText(value) {
  const text = value.trim();
  if (!text) throw new Error('Enter SGF text or a URL.');
  if (text.startsWith('(')) { addGames(parseSgf(text)); return; }
  const url = new URL(text);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Enter an HTTP or HTTPS SGF URL.');
  const result = await api('fetch?url=' + encodeURIComponent(url.href));
  let name = result.name;
  try { name = decodeURIComponent(name); } catch {}
  addGames(importResponse(result), name);
}

function sgfName(tab = currentTab()) {
  const base = (tab.filename || tabTitle(tab)).replace(/\.sgfs?$/i, '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-');
  return (base || 'game') + '.sgf';
}

function sgfFor(tab = currentTab()) {
  flushText();
  return serializeSgf([exportRoot(tab.game)], { utf8: true });
}

function exportRoot(item) {
  const root = analysis.reviewRoot(item);
  return settings.saveReview ? appendReviewComments(root, analysis.results(item, { all: true })) : root;
}

async function savePath(tab, path, conflict) {
  const sgf = sgfFor(tab);
  const content = tabContent(tab);
  const pending = (tab.saving ?? Promise.resolve()).catch(() => {}).then(async () => {
    const etag = conflict ? conflict.etag : path === tab.path ? tab.etag : null;
    const headers = etag ? { 'If-Match': etag } : { 'If-None-Match': '*' };
    let result;
    try {
      result = await api('file?path=' + encodeURIComponent(path), { method: 'PUT', body: { sgf }, headers });
    } catch (error) {
      if (error.status !== 409) throw error;
      if (tabs.includes(tab)) saveConflictDialog(tab, error.data);
      return;
    }
    if (!result?.ok) throw new Error('Disk save is unavailable.');
    tab.path = result.path ?? path;
    tab.pathKey = result.pathKey;
    tab.etag = result.etag;
    delete tab.sourcePathKey;
    delete tab.fileHandle;
    tab.filename = tab.path.split(/[\\/]/).at(-1);
    markSaved(tab, content);
    toast('Saved ' + tab.filename);
  });
  tab.saving = pending;
  try { await pending; }
  finally { if (tab.saving === pending) delete tab.saving; }
}

function markSaved(tab, content) {
  tab.savedSgf = content;
  tab.downloadedUnverified = false;
  scheduleSave();
  repaint();
}

function saveDownload(tab, name, sgf) {
  download(sgf, 'application/x-go-sgf;charset=utf-8', name);
  tab.downloadedUnverified = true;
  scheduleSave();
  repaint();
  toast(downloadWarning);
}

async function saveBrowserFile(tab, name, saveAs = false) {
  if (tab.savingPicker) return;
  const sgf = sgfFor(tab);
  const content = tabContent(tab);
  tab.savingPicker = true;
  try {
    let handle = saveAs ? null : tab.fileHandle;
    if (!handle && globalThis.showSaveFilePicker) {
      try {
        handle = await showSaveFilePicker({ suggestedName: name,
          types: [{ description: 'Go game record', accept: { 'application/x-go-sgf': ['.sgf'] } }] });
      } catch (error) {
        if (error.name === 'AbortError') return;
        if (!['SecurityError', 'NotAllowedError', 'NotSupportedError'].includes(error.name)) throw error;
      }
    }
    if (!handle) { saveDownload(tab, name, sgf); return; }
    const writable = await handle.createWritable();
    try {
      await writable.write(sgf);
      await writable.close();
    } catch (error) {
      await writable.abort().catch(() => {});
      throw error;
    }
    tab.fileHandle = handle;
    tab.filename = handle.name;
    delete tab.path;
    delete tab.pathKey;
    delete tab.sourcePathKey;
    delete tab.etag;
    markSaved(tab, content);
    toast('Saved ' + tab.filename);
  } finally { delete tab.savingPicker; }
}

function saveAsDialog(tab, destination = 'browser') {
  dialog('Save game as', [
    field('Destination', 'destination', { choices: [['browser', 'Browser file picker'], ['disk', 'Local disk through server']], value: destination }),
    field('Filename or path under your home directory', 'name', { value: sgfName(tab), required: '' }),
  ], 'Save game', data => {
    const name = data.name.trim();
    const path = /\.sgf$/i.test(name) ? name : name + '.sgf';
    return data.destination === 'disk' ? savePath(tab, path) : saveBrowserFile(tab, path.split(/[\\/]/).at(-1), true);
  });
}

function saveConflictDialog(tab, conflict) {
  dialog('Disk save conflict', [
    element('p', {}, 'The disk file changed or already exists. Review the destination before replacing it.'),
    element('p', {}, conflict.path),
    field('Action', 'resolution', { choices: [['save-as', 'Save as another file'], ['overwrite', 'Overwrite this file']] }),
  ], 'Continue', data => data.resolution === 'overwrite'
    ? savePath(tab, conflict.path, conflict) : saveAsDialog(tab, 'disk'));
}

async function copyText(text) {
  await navigator.clipboard.writeText(text);
}

function exportView() {
  if (!boardView || frame) {
    if (frame) cancelAnimationFrame(frame);
    render();
  }
  return {
    ...boardView, pv: [], hover: null, pending: null, cursor: null,
  };
}

function exportBoard(svg) {
  const view = exportView();
  const { width, height } = view.position;
  const w = Math.round(1000 * (width + 1) / Math.max(width + 1, height + 1));
  const h = Math.round(1000 * (height + 1) / Math.max(width + 1, height + 1));
  const name = sgfName().replace(/\.sgf$/i, '');
  if (svg) download(boardSvg(view, w, h), 'image/svg+xml', name + '.svg');
  else {
    const canvas = element('canvas');
    canvas.width = w;
    canvas.height = h;
    drawBoard(view, w, h, canvas.getContext('2d'));
    canvas.toBlob(blob => { if (blob) download(blob, 'image/png', name + '.png'); }, 'image/png');
  }
}

function grid(...fields) {
  const node = element('div', { class: 'dialog-grid' });
  node.append(...fields);
  return node;
}

function newGameDialog() {
  dialog('New game', [
    grid(field('Columns', 'width', { type: 'number', min: 2, max: 25, value: 19, required: '' }),
      field('Rows', 'height', { type: 'number', min: 2, max: 25, value: 19, required: '' }),
      field('Rules', 'rules', { choices: rulesChoices, value: 'Japanese' }),
      field('Komi', 'komi', { type: 'number', step: 'any', value: 6.5, required: '' }),
      field('Handicap stones', 'handicap', { type: 'number', min: 0, max: 625, value: 0, required: '' }),
      field('Handicap placement', 'placement', { choices: [['fixed', 'Fixed star points'], ['free', 'Free placement']], value: 'fixed' })),
  ], 'Create game', data => {
    const width = +data.width;
    const height = +data.height;
    const count = +data.handicap;
    if (count === 1 || count > width * height) throw new Error('Enter zero or at least two handicap stones within the board size.');
    const fixed = data.placement === 'fixed' && count > 0;
    const handicap = fixed ? fixedHandicap(width, height, count) : [];
    if (fixed && !handicap.length) throw new Error('This size or count requires free handicap placement.');
    const props = { KM: [data.komi], RU: [data.rules] };
    if (count) {
      props.HA = [String(count)];
      props.PL = ['W'];
      if (fixed) props.AB = handicap.map(point => writePoint(point, width));
    }
    appendTab(newGame(width, height, props), '', false);
    activate(tabs.length - 1);
    chooseTool(count && !fixed ? 'AB' : 'play');
    if (count && !fixed) toast('Place ' + count + ' Black handicap stones, then switch to Play.');
  });
}

async function settingsDialog() {
  const engine = await api('settings').catch(() => null);
  dialog('Settings', [
    grid(field('Theme', 'theme', { choices: [['light', 'Light'], ['dark', 'Dark']], value: settings.theme }),
      field('Move numbers', 'moveNumbers', { choices: [['none', 'None'], ['last', 'Last N moves'], ['all', 'All moves']], value: settings.moveNumbers }),
      field('Last N', 'lastN', { type: 'number', min: 1, max: 9999, value: settings.lastN, required: '' }),
      field('KataGo visits', 'visits', { type: 'number', min: 1, max: 100000, value: settings.visits, placeholder: String(analysis.defaults.maxVisits ?? 125) }),
      field('Candidate moves', 'candidateCount', { type: 'number', min: 1, max: 12, value: settings.candidateCount, required: '' }),
      field('Candidate labels', 'candidateLabels', { choices: [['winrate', 'Win rate'], ['winrate+visits', 'Win rate + visits'],
        ['winrate+score', 'Win rate + score'], ['score', 'Score']], value: settings.candidateLabels }),
      field('Variation markers', 'style', { choices: [['0', 'Next moves'], ['1', 'Sibling moves'], ['2', 'Hidden']], value: String(Math.min(2, +(game().root.props.ST?.[0] ?? 0))) })),
    field('Fallback encoding for GIB, NGF and SGF without a charset', 'fallbackEncoding', {
      choices: [['', 'Automatic'], ['gb2312', 'GB2312 / GBK'], ['euc-kr', 'EUC-KR'], ['shift_jis', 'Shift_JIS'], ['big5', 'Big5']],
      value: settings.fallbackEncoding,
    }),
    field('Show board coordinates', 'coordinates', { type: 'checkbox', value: settings.coordinates }),
    field('Keep coordinates visible on small boards', 'forceCoordinates', { type: 'checkbox', value: settings.forceCoordinates }),
    field('Play placement sound', 'sound', { type: 'checkbox', value: settings.sound }),
    field('Use positional superko', 'superko', { type: 'checkbox', value: settings.superko }),
    field('Include KataGo evaluations in exported SGF comments', 'saveReview', { type: 'checkbox', value: settings.saveReview }),
    ...(engine ? Object.entries(enginePaths).map(([key, label]) => field(label, key, { value: engine[key], placeholder: 'Managed installation' })) : []),
  ], 'Apply settings', async data => {
    if (engine) {
      const paths = Object.fromEntries(Object.keys(enginePaths).map(key => [key, data[key].trim()]));
      if (Object.keys(paths).some(key => paths[key] !== engine[key])) {
        analysis.defaults = await api('settings', { method: 'PUT', body: paths });
      }
      for (const key of Object.keys(enginePaths)) delete data[key];
    }
    const from = game().current;
    if (String(Math.min(2, +(game().root.props.ST?.[0] ?? 0))) !== data.style) game().setProperties(game().root.id, { ST: [data.style] });
    Object.assign(settings, data, { lastN: +data.lastN, candidateCount: +data.candidateCount, visits: +data.visits || '',
      coordinates: data.coordinates === 'on', forceCoordinates: data.forceCoordinates === 'on',
      sound: data.sound === 'on', superko: data.superko === 'on', saveReview: data.saveReview === 'on' });
    delete settings.style;
    changed(from);
  });
}

function mergeGamesDialog() {
  const sources = tabs.slice();
  const list = element('fieldset', { class: 'merge-tabs' });
  list.append(element('legend', {}, 'Open games'));
  for (const tab of sources) list.append(field(tabTitle(tab), tab.id, { type: 'checkbox' }));
  const files = field('SGF files', 'files', { type: 'file', accept: '.sgf,.sgfs', multiple: '' });
  const input = files.querySelector('input');
  dialog('Merge games into collection', [list, files], 'Download collection', async data => {
    flushText();
    const roots = sources.filter(tab => data[tab.id]).map(tab => exportRoot(tab.game));
    for (const file of input.files) roots.push(...importSgf(await file.arrayBuffer()));
    if (!roots.length) throw new Error('Select open games or SGF files to merge.');
    download(serializeSgf(roots, { utf8: true }), 'application/x-go-sgf;charset=utf-8', 'go-games.sgf');
    const warning = gameResultWarning(roots);
    if (warning) toast(warning);
  });
}

function validatedResultField(name, value) {
  const control = field('Result', name, { value, placeholder: 'B+R, W+0.5, or 0' });
  const input = control.querySelector('input');
  const message = element('small', { role: 'status' });
  function validate() {
    const warning = resultWarning(input.value);
    message.textContent = warning;
    input.setAttribute('aria-invalid', String(Boolean(warning)));
    input.setCustomValidity(input.value === value ? '' : warning);
  }
  input.addEventListener('input', validate);
  control.append(message);
  validate();
  return control;
}

function gameInfoDialog() {
  const item = game();
  const { props, id } = metadata();
  const originalKomi = props.KM?.[0];
  const effective = effectiveKomi(item.root, gameRules(props.RU?.[0]), Number(originalKomi));
  const displayKomi = Number.isFinite(Number(originalKomi)) && effective !== Number(originalKomi) ? String(effective) : originalKomi;
  dialog('Game info', [grid(...Object.entries(infoFields).map(([key, label]) =>
    key === 'RE' ? validatedResultField(key, props.RE?.[0] ?? '') :
      field(label, key, { value: (key === 'KM' ? displayKomi : props[key]?.[0]) ?? '', type: key === 'GC' ? 'textarea' : 'text' })))],
  'Save game info', data => shift(() => {
    if (data.KM === displayKomi && data.RU === (props.RU?.[0] ?? '')) delete data.KM;
    item.setProperties(id, Object.fromEntries(Object.entries(data).map(([key, value]) => [key, values(value)])));
  }));
}

function annotationDialog() {
  const props = game().node.props;
  const group = (label, name, keys) => {
    const choices = keys.flatMap(key => isFlagAnnotation(key) ? [[key + ':1', annotationFields[key]]] :
      [[key + ':1', annotationFields[key]], [key + ':2', annotationFields[key] + ' (strong)']]);
    const key = keys.find(key => props[key]);
    const selected = key ? key + ':' + (props[key][0] === '2' && !isFlagAnnotation(key) ? '2' : '1') : '';
    const fieldset = element('fieldset', { class: 'annotations' });
    fieldset.append(element('legend', {}, label));
    for (const [value, text] of [['', 'None'], ...choices]) {
      const row = element('label');
      row.append(element('input', { type: 'radio', name, value, checked: value === selected ? '' : undefined }),
        document.createTextNode(text));
      fieldset.append(row);
    }
    return fieldset;
  };
  const fields = [group('Position', 'positionAnnotation', positionAnnotations)];
  if (props.B || props.W) fields.unshift(group('Move', 'moveAnnotation', moveAnnotations));
  dialog('Node annotations', [grid(...fields)], 'Apply annotations', data =>
    shift(() => game().setProperties(game().current, annotationChanges(game().node, data.moveAnnotation, data.positionAnnotation))));
}

function searchForward(predicate) {
  const item = game();
  const line = item.line();
  const next = line.slice(line.findIndex(node => node.id === item.current) + 1).find(predicate);
  if (next) shift(() => item.jump(next.id));
  else toast('No later matching node on this line.');
}

async function installEngine(repair) {
  installing = true;
  repaint();
  try { await analysis.install(repair); }
  finally { installing = false; repaint(); }
}

let onlineProvider = null;
let lastProvider = 'pandanet';
function openOnlineReview(sgf, filename, color, speed) {
  showOnline(null);
  addGames(parseSgf(sgf), filename);
  if (color === 'B' || color === 'W') {
    currentTab().reviewFocus = color;
    currentTab().graphMode = color === 'W' ? 'winrateWhite' : 'winrate';
    scheduleSave();
  }
  if (analysis.canReview) actions.review(false, speed);
  else toast('Game opened. Choose Review game when KataGo is ready.');
}
const pandanet = new PandanetView(openOnlineReview);
const ogs = new OgsView($('ogs'), openOnlineReview);
const playok = new PlayOkView($('playok'), openOnlineReview);
const kgs = new KgsView($('kgs'), openOnlineReview);

const displayProviders = setupProviders({
  review: openOnlineReview, download,
  preferences: () => ({ ...reviewBudget(settings, analysis.defaults), fallbackEncoding: settings.fallbackEncoding, speed: settings.reviewSpeed }),
});

function showOnline(provider) {
  if (provider === onlineProvider) return;
  onlineProvider = provider;
  if (!automatch) updateAutomatchButton();
  if (provider) lastProvider = provider;
  $('workspace').hidden = Boolean(provider);
  $('online-servers').hidden = !provider;
  $('online-toggle').textContent = provider ? 'Back to Studio' : 'Online play';
  $('online-toggle').setAttribute('aria-expanded', String(Boolean(provider)));
  document.body.classList.toggle('online-open', Boolean(provider));
  for (const button of $('online-servers').querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.action === 'online-' + provider));
  }
  pandanet.show(provider === 'pandanet');
  ogs.show(provider === 'ogs');
  playok.show(provider === 'playok');
  kgs.show(provider === 'kgs');
  displayProviders(provider);
  if (!provider) repaint();
}

let automatch, clearAutomatchStatus;
function updateAutomatchButton() {
  const button = $('automatch-toggle');
  // These providers use separate matchmaking. Never start a search
  // on unrelated servers from this screen. An active search can still be cancelled.
  button.hidden = additionalServers.includes(onlineProvider);
  const local = onlineProvider === 'pandanet';
  button.textContent = local ? 'Pandanet Automatch' : 'Automatch';
  button.title = local ? 'Search only Pandanet with your selected settings' : 'Search across servers';
}

function automatchStatus(text) {
  clearTimeout(clearAutomatchStatus);
  const label = $('automatch-status');
  if (label.textContent !== text) label.textContent = text;
  $('automatch-panel').hidden = false;
}

async function toggleAutomatch() {
  const button = $('automatch-toggle');
  if (automatch) {
    automatch.abort();
    button.disabled = true;
    automatchStatus('Canceling searches…');
    return;
  }

  if (additionalServers.includes(onlineProvider)) return;
  const pandanetOnly = onlineProvider === 'pandanet';
  const pandanetOptions = pandanetOnly ? pandanet.matchOptions() : undefined;
  if (pandanetOptions === null) return;
  automatch = new AbortController();
  button.textContent = 'Cancel Automatch';
  $('automatch-games').replaceChildren();
  automatchStatus('Checking servers…');
  const lateMatches = new Set();
  const run = () => runAutomatch({
    signal: automatch.signal, pandanetOnly, pandanetOptions,
    onStatus: automatchStatus,
    onMatch(provider) {
      button.disabled = true;
      automatchStatus(pandanetOnly ? 'Opening your Pandanet game…' :
        serverNames[provider] + ' found a game. Closing other searches…');
      showOnline(provider);
    },
    onLateMatch(provider) {
      if (lateMatches.has(provider)) return;
      lateMatches.add(provider);
      const link = element('button', { type: 'button' }, 'Open ' + serverNames[provider] + ' game');
      link.addEventListener('click', () => showOnline(provider));
      $('automatch-games').append(link);
      toast('A game started on ' + serverNames[provider] + ' while its search was closing.');
    },
  });

  try {
    if (navigator.locks) {
      await navigator.locks.request('opengo-automatch', { ifAvailable: true }, async lock => {
        if (lock) await run();
        else automatchStatus('Automatch is already running in another OpenGo tab.');
      });
    } else await run();
  } catch (error) {
    automatchStatus(error.message);
  } finally {
    automatch = null;
    updateAutomatchButton();
    button.disabled = false;
    // Late games and uncertain cancellations must stay actionable.
    if (!lateMatches.size && !$('automatch-status').textContent.includes('Could not confirm')) {
      clearAutomatchStatus = setTimeout(() => { $('automatch-panel').hidden = true; }, 8000);
    }
  }
}

const actions = {
  automatch: toggleAutomatch,
  online: () => showOnline(onlineProvider ? null : lastProvider),
  'online-pandanet': () => showOnline('pandanet'),
  'online-ogs': () => showOnline('ogs'),
  'online-playok': () => showOnline('playok'),
  'online-kgs': () => showOnline('kgs'),
  ...Object.fromEntries(additionalServers.map(site => ['online-' + site, () => showOnline(site)])),
  new: newGameDialog,
  open: () => $('file-picker').click(),
  'open-text': () => dialog('Open SGF text or URL', [field('SGF or URL', 'source', { type: 'textarea', required: '', placeholder: '(;FF[4]GM[1]SZ[19]…)' })], 'Open game', data => openText(data.source)),
  'open-path': () => dialog('Open from disk', [field('Path under your home directory', 'path', { required: '', placeholder: 'Documents/game.sgf' })], 'Open game', async data => {
    const result = await api('file?path=' + encodeURIComponent(data.path));
    const existing = tabs.findIndex(tab => {
      const restoredKey = tab.path && (/^[a-z]:/i.test(tab.path) ? tab.path.toLowerCase() : tab.path);
      return (tab.pathKey ?? restoredKey) === result.pathKey || tab.sourcePathKey === result.pathKey;
    });
    if (existing >= 0) {
      activate(existing);
      renderTabs();
      $('game-tab-' + existing).focus();
      toast('This file is already open.');
      return;
    }
    addGames(importResponse(result), result.name, result);
  }),
  save: () => currentTab().path ? savePath(currentTab(), currentTab().path) : saveBrowserFile(currentTab(), sgfName()),
  'save-as': () => saveAsDialog(currentTab()),
  'merge-games': mergeGamesDialog,
  'save-collection': () => {
    flushText();
    download(serializeSgf(tabs.map(tab => exportRoot(tab.game)), { utf8: true }), 'application/x-go-sgf;charset=utf-8', 'go-games.sgf');
  },
  'copy-sgf': async () => {
    const text = sgfFor();
    try { await copyText(text); toast('SGF copied'); }
    catch {
      dialog('Copy SGF', [field('Select and copy this SGF', 'sgf', { type: 'textarea', value: text, readonly: '' })], 'Done', () => {});
      $('dialog-fields').querySelector('textarea').select();
    }
  },
  'export-png': () => exportBoard(false),
  'export-svg': () => exportBoard(true),
  print: () => window.print(),
  settings: settingsDialog,
  info: gameInfoDialog,
  annotations: annotationDialog,
  'named-nodes': () => {
    flushText();
    const item = game();
    const names = namedNodes(item.root);
    if (!names.length) { toast('No named nodes. Add a name in the Comments panel.'); return; }
    const choices = names.map(({ id, name, count, row }) =>
      [String(id), (count ? 'Move ' + count : 'Start') + (row ? ' · Variation ' + row : '') + ' · ' + name]);
    dialog('Named nodes', [field('Node', 'node', { choices, value: choices.find(([id]) => +id === item.current)?.[0] ?? choices[0][0] })],
      'Jump to node', data => shift(() => item.jump(Number(data.node))));
  },
  'toggle-tree': () => { settings.treeCollapsed = !settings.treeCollapsed; scheduleSave(); repaint(); },
  'explore-variation': () => {
    const candidate = bestPreview ?? (visible?.position === game().position() && visible.candidates.find(candidate => candidate.point === null));
    if (candidate) exploreVariation(candidate, Boolean(bestPreview));
  },
  help: () => dialog('Keyboard shortcuts', [
    element('p', {}, '← / → previous / next node · Home / End first / last · Page Up / Down skip ten moves'),
    element('p', {}, '↑ / ↓ switch variation · [ previous fork · ] next comment · G jump to a move'),
    element('p', {}, 'V play · B / W add setup stones · E erase · P pass · S score · X estimate score · A live analysis'),
    element('p', {}, 'F1–F8 select Play, Setup, Score, Triangle, Square, Circle, Letter, and Number tools. Ctrl+arrows find marked nodes or switch variations.'),
    element('p', {}, 'Shift+arrows select an intersection on the focused board · Enter use the active tool'),
    element('p', {}, 'In Play, Shift+click jumps to a move at the intersection and Ctrl+Shift+click changes who plays next. In setup, Shift+click adds White and Ctrl+click erases. Shift+click also enters custom letter labels or labels a stone with its move number.'),
    element('p', {}, 'Ctrl+N new · Ctrl+O open · Ctrl+S save · Ctrl+Shift+S save as · Ctrl+Z undo · Ctrl+Shift+Z redo'),
  ], 'Done', () => {}),
  player: () => dialog('Player to move', [field('Next player', 'color', { choices: [['B', 'Black'], ['W', 'White']], value: colorCode(game().position().next) })],
    'Set player', data => shift(() => game().setPlayer(data.color))),
  resign: () => dialog('Game result', [
    validatedResultField('result', metadata().props.RE?.[0] ?? colorCode(opposite(game().position().next)) + '+R'),
  ], 'Write result', data => shift(() => game().setProperties(metadata().id, { RE: values(data.result.trim()) }))),
  pass: () => enterMove(null),
  'estimate-score': () => {
    if (estimate) {
      clearEstimate();
      repaint();
      return;
    }
    chooseTool('play');
    const item = game();
    const position = item.position();
    const config = analysisConfig(item, analysis.defaults);
    const current = estimate = { position, ...influenceEstimate(position, config), source: 'Local influence' };
    if (!analysis.ready) return;
    try {
      current.job = analysis.estimateScore(item, result => {
        if (estimate !== current) return;
        current.job = undefined;
        if (result?.ownership?.length === position.stones.length) {
          current.ownership = result.ownership;
          current.scoreLead = result.rootInfo.scoreLead;
          current.source = 'KataGo estimate';
        } else current.source = 'Local influence';
        repaint();
      });
      current.source = 'Local influence · awaiting KataGo';
    } catch {
      // The local overlay remains available for positions KataGo cannot replay.
    }
  },
  score: () => {
    scoring = !scoring;
    resetBoardInteraction();
    scoreMethod = analysisConfig(game(), analysis.defaults).rules === 'chinese' ? 'chinese' : 'japanese';
    repaint();
  },
  'write-result': () => {
    if (!scoring) return;
    const result = calculateScore(game().position(), dead, scoreMethod, analysisConfig(game(), analysis.defaults).komi, neutral).result;
    shift(() => game().setProperties(metadata().id, { RE: [result] }));
    toast('Result saved as ' + result);
  },
  first: () => shift(() => game().jump(game().root.id)),
  last: () => shift(() => game().jump(game().line().at(-1).id)),
  previous: () => shift(() => game().navigate(-1)),
  next: () => shift(() => game().navigate(1)),
  minus10: () => shift(() => game().navigate(-10)),
  plus10: () => shift(() => game().navigate(10)),
  'prev-var': () => shift(() => game().vary(-1)),
  'next-var': () => shift(() => game().vary(1)),
  'branch-point': () => shift(() => game().jump(game().path().slice(0, -1).reverse().find(node => node.children.length > 1)?.id ?? game().root.id)),
  'next-comment': () => searchForward(node => node.props.C || node.props.N),
  jump: () => dialog('Jump to move', [
    field('Move number', 'number', { type: 'number', value: game().position().moveNumber, required: '' }),
  ], 'Jump', data => shift(() => {
    if (!game().jumpMove(+data.number)) toast('That move number is absent from this line.');
  })),
  'variation-up': () => shift(() => game().moveBranch(-1)),
  'variation-down': () => shift(() => game().moveBranch(1)),
  promote: () => shift(() => { if (game().promote()) toast('Variation promoted to the main line'); }),
  'delete-branch': () => {
    const item = game();
    if (!item.parent) return;
    dialog('Delete branch?', [element('p', {}, 'Delete the selected node and all of its descendants?')], 'Delete branch',
      () => shift(() => item.removeBranch()));
  },
  'copy-branch': () => {
    if (!game().parent) return;
    flushText();
    branchClipboard = { root: copyBranch(game().node), ...game().size };
    repaint();
    toast('Branch copied');
  },
  'cut-branch': () => {
    if (!game().parent) return;
    actions['copy-branch']();
    shift(() => game().removeBranch());
  },
  'paste-branch': () => {
    if (branchClipboard && branchClipboard.width === game().size.width && branchClipboard.height === game().size.height) {
      shift(() => {
        const error = game().pasteBranch(branchClipboard.root, ruleOptions(analysisConfig(game(), analysis.defaults).rules, settings.superko));
        if (error) toast(error);
      });
    }
  },
  'remove-node': () => shift(() => {
    const error = game().removeNode(ruleOptions(analysisConfig(game(), analysis.defaults).rules, settings.superko));
    if (error) toast(error);
  }),
  undo: () => shift(() => { if (game().undo()) resetBoardInteraction(); }),
  redo: () => shift(() => { if (game().redo()) resetBoardInteraction(); }),
  setup: () => installEngine(false),
  'repair-engine': () => installEngine(true),
  live: () => {
    if (!analysis.ready && !analysis.live) { toast('KataGo is unavailable.'); return; }
    analysis.live = !analysis.live;
    analysis.sync();
    repaint();
  },
  review: (remaining = false, speed) => {
    const item = game();
    if (analysis.activeReviews.has(item)) {
      mobileReviews.delete(item);
      analysis.stopReview('', item);
    }
    else if (analysis.canReview) {
      inspector = 'review';
      chooseTool('play');
      analysis.startReview(item, { remaining, speed });
      if (narrowScreen.matches) {
        mobileReviews.add(item);
        requestAnimationFrame(() => $('review-tab').scrollIntoView({ block: 'start' }));
      }
    } else toast('KataGo is unavailable.');
    repaint();
  },
  'review-remaining': () => actions.review(true),
  ownership: () => { settings.ownership = !settings.ownership; scheduleSave(); repaint(); },
};

function dispatch(name) {
  try { Promise.resolve(actions[name]?.()).catch(error => toast(error.message)); }
  catch (error) { toast(error.message); }
}

document.addEventListener('click', event => {
  const button = event.target.closest('button');
  if (button?.dataset.action && !button.disabled) {
    const menu = button.closest('details');
    if (menu) {
      menu.querySelector('summary').focus({ preventScroll: true });
      menu.open = false;
    } else button.focus({ preventScroll: true });
    dispatch(button.dataset.action);
  } else if (button?.dataset.tool) chooseTool(button.dataset.tool);
  else if (button?.dataset.inspector) {
    flushText();
    inspector = button.dataset.inspector;
    repaint();
  }
  for (const menu of document.querySelectorAll('details[open]')) if (!event.target.closest('details') || event.target.closest('details') !== menu) menu.open = false;
});

$('markup').addEventListener('change', event => chooseTool(event.target.value || 'play'));
$('score-method').addEventListener('change', event => { scoreMethod = event.target.value; repaint(); });
$('graph-mode').addEventListener('change', event => {
  if (currentTab().graphMode) currentTab().graphMode = event.target.value;
  else settings.graphMode = event.target.value;
  scheduleSave();
  repaint();
});
$('review-speed').addEventListener('change', event => {
  settings.reviewSpeed = event.target.value;
  scheduleSave();
  repaint();
});
$('review-focus').addEventListener('change', event => {
  currentTab().reviewFocus = event.target.value;
  bestPreview = null;
  scheduleSave();
  repaint();
});
$('file-picker').addEventListener('change', event => {
  const files = [...event.target.files];
  event.target.value = '';
  loadFiles(files);
});
for (const id of ['comment', 'node-name']) {
  $(id).addEventListener('change', () => { flushText(); repaint(); });
  $(id).addEventListener('input', () => {
    clearTimeout(textTimer);
    textTimer = setTimeout(() => { flushText(); repaint(); }, 650);
  });
}
window.addEventListener('pagehide', () => {
  flushText();
  clearTimeout(storageTimer);
  try {
    const next = sessionChange();
    if (hasSessionChanges(next.change)) {
      stageSession(localStorage, next.change);
      stagedChange = next;
    }
  } catch (error) { storageWarning(error); }
});
window.addEventListener('pageshow', event => { if (event.persisted) saveSession(); });
window.addEventListener('beforeunload', event => {
  flushText();
  if (tabs.some(needsSaveWarning)) {
    event.preventDefault();
    event.returnValue = true;
  }
});
const board = $('board');
const graph = $('graph');
const graphWrap = $('graph-wrap');
const graphSplitter = $('graph-splitter');
const graphPanel = graphSplitter.closest('.analysis-panel');
const boardStage = $('board-stage');
const narrowLayout = matchMedia('(max-width: 650px)');
const splitter = $('tree-splitter');
const sidebar = splitter.closest('.sidebar');
const treePanel = splitter.previousElementSibling;
let treeDrag;
function treeHeightLimits() {
  const controls = treePanel.offsetHeight - $('tree-scroll').clientHeight;
  const min = controls + 32;
  const max = narrowLayout.matches ? 380 : Math.max(min, sidebar.clientHeight - sidebar.firstElementChild.offsetHeight - 154);
  const preferred = Math.min(255, controls + $('tree').offsetHeight);
  return { min, max, preferred };
}
function renderTreeHeight() {
  if (settings.treeCollapsed) return;
  const { min, max, preferred } = treeHeightLimits();
  const height = Math.min(max, Math.max(min, settings.treeHeight || preferred));
  sidebar.style.setProperty('--tree-height', height + 'px');
  splitter.setAttribute('aria-valuemin', String(min));
  splitter.setAttribute('aria-valuemax', String(max));
  splitter.setAttribute('aria-valuenow', String(height));
}
function resizeTree(height) {
  const { min, max } = treeHeightLimits();
  settings.treeHeight = Math.round(Math.min(max, Math.max(min, height)));
  renderTreeHeight();
  scheduleSave();
}
splitter.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  splitter.setPointerCapture(event.pointerId);
  treeDrag = { y: event.clientY, height: treePanel.offsetHeight };
});
splitter.addEventListener('pointermove', event => {
  if (treeDrag) resizeTree(treeDrag.height + event.clientY - treeDrag.y);
});
splitter.addEventListener('lostpointercapture', () => { treeDrag = null; });
splitter.addEventListener('keydown', event => {
  const step = event.key === 'ArrowUp' ? -20 : event.key === 'ArrowDown' ? 20 : 0;
  if (!step) return;
  event.preventDefault();
  resizeTree(treePanel.offsetHeight + step);
});
function currentGraphLimits() {
  const viewportHeight = document.documentElement.clientHeight;
  const panelControls = graphPanel.offsetHeight - graphWrap.offsetHeight;
  const padding = getComputedStyle(boardStage);
  const boardControls = boardStage.parentElement.offsetHeight - boardStage.offsetHeight +
    parseFloat(padding.paddingTop) + parseFloat(padding.paddingBottom);
  return graphHeightLimits(viewportHeight, $('workspace').clientHeight - panelControls, boardControls, narrowLayout.matches);
}
function renderGraphHeight() {
  const { min, max, preferred } = currentGraphLimits();
  const height = Math.min(max, Math.max(min, Number(settings.graphHeight) || preferred));
  graphPanel.style.setProperty('--graph-height', height + 'px');
  graphSplitter.setAttribute('aria-valuemin', String(min));
  graphSplitter.setAttribute('aria-valuemax', String(max));
  graphSplitter.setAttribute('aria-valuenow', String(height));
}
function resizeGraph(height) {
  const { min, max } = currentGraphLimits();
  settings.graphHeight = Math.round(Math.min(max, Math.max(min, height)));
  scheduleSave();
  repaint();
}
let graphDrag;
graphSplitter.addEventListener('pointerdown', event => {
  if (graphDrag || event.button !== 0) return;
  graphSplitter.setPointerCapture(event.pointerId);
  graphDrag = { id: event.pointerId, y: event.clientY, height: graphWrap.offsetHeight };
});
graphSplitter.addEventListener('pointermove', event => {
  if (graphDrag?.id === event.pointerId) resizeGraph(graphDrag.height + graphDrag.y - event.clientY);
});
graphSplitter.addEventListener('lostpointercapture', event => {
  if (graphDrag?.id === event.pointerId) graphDrag = null;
});
graphSplitter.addEventListener('keydown', event => {
  const step = event.key === 'ArrowUp' ? 20 : event.key === 'ArrowDown' ? -20 : 0;
  if (!step) return;
  event.preventDefault();
  resizeGraph(graphWrap.offsetHeight + step);
});
let wheelTime = 0;
function hitBoard(event) {
  const rect = board.getBoundingClientRect();
  const { width, height } = game().size;
  return boardGeometry(width, height, rect.width, rect.height, settings.coordinates).hit(event.clientX - rect.left, event.clientY - rect.top);
}
board.addEventListener('pointermove', event => {
  const point = hitBoard(event);
  if (hover === point && keyboardPoint === null) return;
  keyboardPoint = null;
  hover = point;
  if (visible?.position === game().position()) drawCurrentBoard();
});
board.addEventListener('pointerleave', () => { hover = null; repaint(); });
board.addEventListener('blur', () => { keyboardPoint = null; repaint(); });
board.addEventListener('click', event => usePoint(hitBoard(event), event));
board.addEventListener('wheel', event => {
  if (event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return;
  event.preventDefault();
  if (performance.now() - wheelTime < 65 || !event.deltaY) return;
  wheelTime = performance.now();
  dispatch(event.deltaY > 0 ? 'next' : 'previous');
}, { passive: false });

function inspectGraph(event, jump) {
  if (!visible) return;
  const rect = graph.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const { line, snapshot, graphBranch } = visible;
  const index = graphX(rect, line.length).index(x);
  const node = line[index];
  if (!node) return;
  if (jump && game().current !== node.id) shift(() => game().jump(node.id));
  const result = snapshot.results.get(node.id)?.rootInfo;
  const position = game().position(node.id);
  const move = moveOf(node, game().size.width, game().size.height);
  const tooltip = $('graph-tooltip');
  const metric = graphMode();
  const perspective = metric === 'winrateWhite' ? 'White' : 'Black';
  tooltip.textContent = (position.moveCount ? 'Move ' + position.moveNumber : 'Start') + (move && move.point !== -1 ? ' · ' + toGtp(move.point, game().size.width, game().size.height) : '') +
    (result ? '\n' + perspective + ' ' + percent(graphWinrate(result.winrate, metric)) + ' · ' + lead(result.scoreLead) : '\nNo evaluation') +
    (snapshot.swings.has(node.id) ? '\n' + swingChange(snapshot.swings.get(node.id)) + ' for ' + colorName(snapshot.swings.get(node.id).color) : '') +
    (graphBranch === node.id ? '\nVariation forks here' : '');
  tooltip.hidden = false;
  placeTooltip(tooltip, x, event.clientY - rect.top, rect.width, rect.height);
}
graph.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  graph.setPointerCapture(event.pointerId);
  inspectGraph(event, true);
});
graph.addEventListener('pointermove', event => inspectGraph(event, graph.hasPointerCapture(event.pointerId) && Boolean(event.buttons)));
graph.addEventListener('pointerleave', () => { $('graph-tooltip').hidden = true; });
graph.addEventListener('pointercancel', () => { $('graph-tooltip').hidden = true; });

const shortcutActions = {
  ArrowLeft: 'previous', ArrowRight: 'next', ArrowUp: 'prev-var', ArrowDown: 'next-var', Home: 'first', End: 'last',
  PageUp: 'minus10', PageDown: 'plus10', '[': 'branch-point', ']': 'next-comment', g: 'jump', p: 'pass', s: 'score',
  a: 'live', x: 'estimate-score', Delete: 'delete-branch', '?': 'help',
};
const shortcutTools = { v: 'play', b: 'AB', w: 'AW', e: 'AE' };
const functionTools = { F1: 'play', F2: 'AB', F4: 'TR', F5: 'SQ', F6: 'CR', F7: 'letters', F8: 'numbers' };
const editable = target => target instanceof HTMLElement && (target.matches('input,textarea,select') || target.isContentEditable);
document.addEventListener('keydown', event => {
  if (onlineProvider || event.defaultPrevented || $('dialog').open) return;
  if (event.key === 'Escape') {
    for (const menu of document.querySelectorAll('details[open]')) menu.open = false;
    pending = null;
    bestPreview = null;
    repaint();
    return;
  }
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  if (event.ctrlKey || event.metaKey) {
    if (editable(event.target) && (key === 'z' || key === 'y')) return;
    if (!editable(event.target) && (key === 'ArrowLeft' || key === 'ArrowRight')) {
      event.preventDefault();
      const item = game();
      const line = item.line();
      const index = line.findIndex(node => node.id === item.current);
      const candidates = key === 'ArrowLeft' ? line.slice(0, index).reverse() : line.slice(index + 1);
      const target = candidates.find(node => node.children.length > 1 || node.props.C || node.props.N ||
        markupProperties.some(property => node.props[property]));
      if (target) shift(() => item.jump(target.id));
      return;
    }
    if (!editable(event.target) && (key === 'ArrowUp' || key === 'ArrowDown')) {
      event.preventDefault();
      dispatch(shortcutActions[key]);
      return;
    }
    const action = { n: 'new', o: 'open', s: event.shiftKey ? 'save-as' : 'save', z: event.shiftKey ? 'redo' : 'undo', y: 'redo', p: 'print' }[key];
    if (action) { event.preventDefault(); dispatch(action); }
    return;
  }
  if (event.altKey || editable(event.target)) return;
  if (event.target === graph && visible && (key === 'ArrowLeft' || key === 'ArrowRight')) {
    event.preventDefault();
    const line = visible.line;
    const current = line.findIndex(node => node.id === game().current);
    const index = current >= 0 ? current : line.findIndex(node => node.id === visible.snapshot.branch);
    const next = line[Math.max(0, Math.min(line.length - 1, index + (key === 'ArrowLeft' ? -1 : 1)))];
    if (next) shift(() => game().jump(next.id));
    return;
  }
  if (event.target === board && event.shiftKey && key.startsWith('Arrow')) {
    event.preventDefault();
    const position = game().position();
    const point = keyboardPoint ?? hover ?? position.last ?? Math.floor(position.height / 2) * position.width + Math.floor(position.width / 2);
    const x = Math.max(0, Math.min(position.width - 1, point % position.width + (key === 'ArrowLeft' ? -1 : key === 'ArrowRight' ? 1 : 0)));
    const y = Math.max(0, Math.min(position.height - 1, Math.floor(point / position.width) + (key === 'ArrowUp' ? -1 : key === 'ArrowDown' ? 1 : 0)));
    hover = null;
    keyboardPoint = y * position.width + x;
    board.setAttribute('aria-description', 'Selected ' + toGtp(keyboardPoint, position.width, position.height));
    repaint();
    return;
  }
  if (event.target === board && key === 'Enter') {
    event.preventDefault();
    usePoint(keyboardPoint ?? hover, event);
  } else if (Object.hasOwn(shortcutTools, key) || Object.hasOwn(functionTools, key)) {
    event.preventDefault();
    chooseTool(shortcutTools[key] ?? functionTools[key]);
  } else if (key === 'F3') {
    event.preventDefault();
    if (!scoring) dispatch('score');
  } else if (Object.hasOwn(shortcutActions, key)) {
    event.preventDefault();
    dispatch(shortcutActions[key]);
  }
});

document.addEventListener('paste', event => {
  if (onlineProvider) return;
  if (editable(event.target) || $('dialog').open) return;
  const text = event.clipboardData?.getData('text/plain')?.trim();
  if (text && /^\(\s*;/.test(text)) {
    event.preventDefault();
    openText(text).catch(error => toast(error.message));
  }
});

document.addEventListener('dragenter', event => {
  if (onlineProvider) return;
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  dropDepth++;
  $('drop-overlay').hidden = false;
});
document.addEventListener('dragover', event => {
  if (onlineProvider) return;
  if (!event.dataTransfer?.types.includes('Files')) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});
document.addEventListener('dragleave', () => {
  if (dropDepth > 0) dropDepth--;
  if (!dropDepth) $('drop-overlay').hidden = true;
});
document.addEventListener('drop', event => {
  if (onlineProvider) return;
  if (!event.dataTransfer?.files.length) return;
  event.preventDefault();
  dropDepth = 0;
  $('drop-overlay').hidden = true;
  loadFiles([...event.dataTransfer.files]);
});

const resize = new ResizeObserver(repaint);
resize.observe($('board-stage'));
resize.observe($('graph-wrap'));
resize.observe($('tree-scroll'));
window.addEventListener('resize', repaint);
const onlineUrl = new URLSearchParams(window.location.search);
const requestedServer = onlineUrl.get('server');
if (Object.hasOwn(serverNames, requestedServer) || additionalServers.includes(requestedServer)) showOnline(requestedServer);
else if (onlineUrl.get('pandanet') === '1') showOnline('pandanet');
if (onlineUrl.get('server') === 'ogs' && onlineUrl.has('state') && (onlineUrl.has('code') || onlineUrl.has('error'))) {
  const state = onlineUrl.get('state');
  const code = onlineUrl.get('code');
  const denied = onlineUrl.has('error');
  window.history.replaceState(null, '', '/?server=ogs');
  void ogs.send('oauthComplete', { state, code, denied });
}
repaint();
