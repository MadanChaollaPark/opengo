export const indexKey = 'goban-studio-session-v2';
const legacyKey = 'goban-studio-session-v1';
const recordPrefix = indexKey + ':game:';
const journalPrefix = indexKey + ':pending:';

function read(storage, key) {
  try { return JSON.parse(storage.getItem(key)); }
  catch (error) { if (!(error instanceof SyntaxError)) throw error; }
}

function keys(storage) {
  return Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter(Boolean);
}

function packGame(game) {
  if (!Array.isArray(game.root?.children)) return game;
  // Parent indexes keep the JSON depth bounded regardless of the SGF tree's depth.
  const { root, ...metadata } = game;
  const queue = [[root, -1]];
  const tree = [];
  for (const [node, parent] of queue) {
    const { children, ...data } = node;
    for (const child of children) queue.push([child, tree.length]);
    tree.push([data, parent]);
  }
  return { ...metadata, tree };
}

function unpackGame(game) {
  if (!Array.isArray(game?.tree)) return game;
  const { tree, ...metadata } = game;
  const nodes = [];
  for (const [data, parent] of tree) {
    const node = { ...data, children: [] };
    if (parent >= 0) {
      if (!nodes[parent]) return;
      nodes[parent].children.push(node);
    }
    nodes.push(node);
  }
  return { ...metadata, root: nodes[0] };
}

function isVersion(record, version) {
  return record?.version === version || record?.contentVersion === version;
}

export function commitSession(storage, change) {
  const index = read(storage, indexKey) ?? {};
  const ids = new Set(index.ids);
  const written = new Map();
  for (const { id, expected, contentChanged, version, game } of change.games) {
    const existing = read(storage, recordPrefix + id);
    const previousWrite = isVersion(existing, version) ? existing : read(storage, recordPrefix + version);
    if (isVersion(previousWrite, version)) {
      ids.add(previousWrite.id);
      written.set(id, previousWrite);
      continue;
    }
    const current = existing?.contentVersion ?? existing?.version;
    if (current !== expected && !contentChanged) continue;
    // Two tabs can edit a shared game independently. Keep both copies if they diverge.
    const target = current === expected ? id : version;
    const contentVersion = contentChanged ? version : current;
    const record = { id: target, version, contentVersion, owner: change.owner, updatedAt: change.updatedAt, game };
    storage.setItem(recordPrefix + target, JSON.stringify({ ...record, game: packGame(game) }));
    ids.add(target);
    written.set(id, record);
  }
  for (const { id, expected } of change.closed) {
    const record = read(storage, recordPrefix + id);
    if ((record?.contentVersion ?? record?.version) !== expected) continue;
    storage.removeItem(recordPrefix + id);
    ids.delete(id);
  }
  const selected = change.active ?? index.active;
  const active = written.get(selected)?.id ?? selected;
  storage.setItem(indexKey, JSON.stringify({
    ids: [...ids], active, settings: { ...index.settings, ...change.settings },
  }));
  return written;
}

export function stageSession(storage, change) {
  const games = change.games.map(entry => ({ ...entry, game: packGame(entry.game) }));
  storage.setItem(journalPrefix + change.owner, JSON.stringify({ ...change, games }));
}

export function committedGame(storage, id, version) {
  const original = read(storage, recordPrefix + id);
  if (isVersion(original, version)) return original;
  const copy = read(storage, recordPrefix + version);
  return isVersion(copy, version) ? copy : undefined;
}

export function recoverSession(storage) {
  migrateSession(storage);
  replayJournals(storage, keys(storage));
}

function replayJournals(storage, sessionKeys) {
  const journals = sessionKeys.filter(key => key.startsWith(journalPrefix))
    .map(key => ({ key, change: read(storage, key) }))
    .filter(entry => entry.change)
    .sort((a, b) => a.change.updatedAt - b.change.updatedAt);
  for (const { key, change } of journals) {
    commitSession(storage, change);
    storage.removeItem(key);
  }
}

function migrateSession(storage) {
  const index = read(storage, indexKey);
  const legacy = read(storage, legacyKey);
  if (!index && legacy?.tabs?.length) {
    const games = legacy.tabs.map((game, i) => ({
      id: 'legacy-' + i, version: 'legacy-' + i, contentChanged: true,
      game: legacy.version === 2 ? game : { ...game, savedSgf: game.savedSgf ?? null },
    }));
    commitSession(storage, { owner: 'legacy', updatedAt: Date.now(), games, closed: [],
      active: games[legacy.active]?.id, settings: legacy.settings });
  }
  if (legacy && (index || legacy.tabs?.length)) storage.removeItem(legacyKey);
}

export function restoreSession(storage) {
  const entries = new Map(keys(storage)
    .filter(key => key === indexKey || key === legacyKey || key.startsWith(recordPrefix) || key.startsWith(journalPrefix))
    .map(key => [key, storage.getItem(key)]));
  const writes = [];
  const memory = {
    getItem: key => entries.get(key) ?? null,
    setItem(key, value) {
      entries.set(key, value);
      writes.push(() => storage.setItem(key, value));
    },
    removeItem(key) {
      entries.delete(key);
      writes.push(() => storage.removeItem(key));
    },
  };
  migrateSession(memory);
  replayJournals(memory, [...entries.keys()]);
  const index = read(memory, indexKey);
  const ids = new Set(index?.ids);
  for (const key of entries.keys()) {
    if (key.startsWith(recordPrefix)) ids.add(key.slice(recordPrefix.length));
  }
  const records = [...ids].map(id => read(memory, recordPrefix + id)).filter(Boolean)
    .map(record => ({ ...record, game: unpackGame(record.game) })).filter(record => record.game?.root);
  let warning;
  try { for (const write of writes) write(); }
  catch (error) { warning = error; }
  return { records, settings: index?.settings, active: index?.active, warning };
}

export function withSessionLock(action) {
  return globalThis.navigator?.locks ? navigator.locks.request(indexKey, action) : Promise.resolve().then(action);
}
