'use strict';

const path = require('node:path');
const { EventEmitter } = require('node:events');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const { DEFAULTS, RULES, InputError, numberField } = require('./config');

const COLUMNS = 'ABCDEFGHJKLMNOPQRSTUVWXYZ';

function clientId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 256) {
    throw new InputError('id must be a nonempty string of up to 256 characters.');
  }
  return value;
}

function toKataGoQuery(body, settings = DEFAULTS) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new InputError('Analysis request must be a JSON object.');
  }
  const id = clientId(body.id);
  const boardXSize = numberField(body.boardXSize, 'boardXSize', 2, 25, true);
  const boardYSize = numberField(body.boardYSize, 'boardYSize', 2, 25, true);
  const komi = numberField(body.komi, 'komi', -400, 400);
  const rules = body.rules ?? settings.rules;
  if (!RULES.includes(rules)) throw new InputError(`rules must be one of ${RULES.join(', ')}.`);
  function positions(value, field) {
    if (!Array.isArray(value) || value.length > 10000) {
      throw new InputError(`${field} must be an array of up to 10,000 color/coordinate pairs.`);
    }
    return value.map((pair, i) => {
      if (!Array.isArray(pair) || pair.length !== 2 || !['B', 'W'].includes(pair[0]) ||
          typeof pair[1] !== 'string') {
        throw new InputError(`${field}[${i}] must contain a B/W color and a GTP coordinate.`);
      }
      const [color, coordinate] = pair;
      if (field === 'moves' && coordinate.toLowerCase() === 'pass') return [color, 'pass'];
      const match = /^([A-HJ-Z])([1-9]\d?)$/i.exec(coordinate);
      if (!match || COLUMNS.indexOf(match[1].toUpperCase()) >= boardXSize ||
          Number(match[2]) > boardYSize) {
        throw new InputError(`${field}[${i}] has a coordinate outside the board: ${coordinate}.`);
      }
      return [color, coordinate.toUpperCase()];
    });
  }
  const moves = positions(body.moves ?? [], 'moves');
  const initialStones = positions(body.initialStones ?? [], 'initialStones');
  const turns = body.analyzeTurns ?? [moves.length];
  if (!Array.isArray(turns) || turns.length === 0 || turns.length > moves.length + 1) {
    throw new InputError('analyzeTurns must be a nonempty list of turn numbers.');
  }
  const analyzeTurns = turns.map(turn => numberField(turn, 'analyzeTurns entry', 0, moves.length, true));
  if (new Set(analyzeTurns).size !== analyzeTurns.length) {
    throw new InputError('analyzeTurns entries must be unique.');
  }
  const query = {
    id, boardXSize, boardYSize, rules,
    komi: Math.sign(komi) * Math.round(Math.abs(komi) * 2) / 2,
    initialStones, moves, analyzeTurns,
    maxVisits: numberField(body.maxVisits ?? settings.maxVisits, 'maxVisits', 1, 10000000, true),
    overrideSettings: { reportAnalysisWinratesAs: 'BLACK', maxTime: settings.maxTime || 1e20 },
  };
  if (body.initialPlayer !== undefined) {
    if (!['B', 'W'].includes(body.initialPlayer)) throw new InputError('initialPlayer must be B or W.');
    query.initialPlayer = body.initialPlayer;
  }
  for (const field of ['includeOwnership', 'includePVVisits']) {
    if (body[field] === undefined) continue;
    if (typeof body[field] !== 'boolean') throw new InputError(`${field} must be a boolean.`);
    query[field] = body[field];
  }
  if (body.priority !== undefined) {
    query.priority = numberField(body.priority, 'priority', Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, true);
  }
  if (body.reportDuringSearchEvery !== undefined) {
    query.reportDuringSearchEvery = numberField(body.reportDuringSearchEvery, 'reportDuringSearchEvery', 0.001, 1000000);
  }
  return query;
}

function analysisPayload(result, id) {
  const { turnNumber, isDuringSearch, rootInfo, moveInfos, ownership } = result;
  const { winrate, scoreLead, visits, currentPlayer } = rootInfo;
  return {
    id, turnNumber, isDuringSearch,
    rootInfo: { winrate, scoreLead, visits, currentPlayer },
    moveInfos: moveInfos.map(({ move, visits, winrate, scoreLead, prior, order, pv, lcb, pvVisits }) =>
      ({ move, visits, winrate, scoreLead, prior, order, pv, lcb, ...(pvVisits && { pvVisits }) })),
    ownership,
  };
}

class KataGo extends EventEmitter {
  constructor(spawnProcess = spawn) {
    super();
    this.spawnProcess = spawnProcess;
    this.sequence = 0;
    this.clients = new Map();
    this.queries = new Map();
    this.failures = 0;
    this.state = 'missing';
  }

  status(engine, message, extra = {}) {
    this.state = engine;
    this.emit('status', { engine, message, ...extra });
  }

  start(options) {
    if (this.process || this.restartTimer) return;
    this.options = options;
    this.failures = 0;
    this.launch();
  }

  launch() {
    const { executable, model, config, numThreads, backend } = this.options;
    this.status('starting', 'Starting KataGo…', { backend, model: path.basename(model) });
    const child = this.spawnProcess(executable, [
      'analysis', '-config', config, '-model', model, '-quit-without-waiting',
      '-override-config', `reportAnalysisWinratesAs=BLACK,numSearchThreadsPerAnalysisThread=${numThreads}`,
    ], { cwd: path.dirname(config), windowsHide: true });
    const process = { child, diagnostics: '', started: 0, stopping: false, backend };
    this.process = process;
    const stdout = readline.createInterface({ input: child.stdout });
    const stderr = readline.createInterface({ input: child.stderr });
    function startupTimeout(ms) {
      clearTimeout(process.startupTimer);
      process.startupTimer = setTimeout(() => {
        process.failure = 'KataGo did not finish starting.';
        child.kill();
      }, ms);
      process.startupTimer.unref();
    }
    startupTimeout(90000);
    stdout.on('line', line => this.onLine(process, line));
    stderr.on('line', line => {
      process.diagnostics = (process.diagnostics + line + '\n').slice(-4000);
      const identified = (line.match(/(?:using|initializing)\s+(opencl|cuda|eigen|metal)/i)?.[1] ??
        line.match(/^(metal) backend\b/i)?.[1]);
      if (identified) process.backend = identified.toLowerCase();
      if (!process.started && !process.stopping && /performing autotuning|beginning gpu tuning|^tuning /i.test(line)) {
        this.status('starting', 'KataGo is tuning OpenCL. The first launch may take several minutes.');
        startupTimeout(5 * 60 * 1000);
      }
    });
    child.on('error', error => { process.failure = error.message; });
    child.stdin.on('error', error => {
      process.failure ??= error.message;
      if (!process.stopping) child.kill();
    });
    process.closed = new Promise(resolve => child.on('close', (code, signal) => {
      clearTimeout(process.startupTimer);
      stdout.close();
      stderr.close();
      this.onClose(process, code, signal);
      resolve();
    }));
    this.write({ id: 'version', action: 'query_version' });
  }

  write(query) {
    const input = this.process?.child.stdin;
    if (!input?.writable) throw new Error('KataGo is not accepting requests.');
    input.write(JSON.stringify(query) + '\n');
  }

  submit(query) {
    if (this.state !== 'ready' || this.process?.stopping) throw new Error('KataGo is not ready.');
    if ((!this.clients.has(query.id) && this.clients.size >= 64) ||
        this.process.child.stdin.writableLength > 2 * 1024 * 1024) {
      throw new Error('KataGo has too many requests queued. Try again when some finish.');
    }
    this.terminate(query.id);
    const wireId = `query-${++this.sequence}`;
    this.write({ ...query, id: wireId });
    this.clients.set(query.id, wireId);
    this.queries.set(wireId, { id: query.id, turns: new Set(query.analyzeTurns) });
  }

  terminate(id) {
    if (id === undefined) {
      if (this.queries.size) this.write({ id: 'cancel', action: 'terminate_all' });
      this.clients.clear();
      this.queries.clear();
      return;
    }
    const wireId = this.clients.get(id);
    if (!wireId) return;
    this.write({ id: 'cancel', action: 'terminate', terminateId: wireId });
    this.clients.delete(id);
    this.queries.delete(wireId);
  }

  onLine(process, line) {
    if (this.process !== process || process.stopping) return;
    let result;
    try { result = JSON.parse(line); } catch { return; }
    if (!result || typeof result !== 'object') return;
    if (result.id === 'version' && result.version && !process.started) {
      clearTimeout(process.startupTimer);
      process.started = Date.now();
      this.status('ready', 'KataGo is ready.', { katagoVersion: result.version, backend: process.backend });
      return;
    }
    const query = this.queries.get(result.id);
    if (!query) return;
    if (result.error || result.noResults) {
      const message = result.error || 'KataGo returned no analysis for the requested position.';
      this.emit('queryError', { id: query.id, message: result.field ? `${result.field}: ${message}` : message });
      this.queries.delete(result.id);
      this.clients.delete(query.id);
      return;
    }
    const hasTurn = Number.isInteger(result.turnNumber);
    if (hasTurn && !query.turns.has(result.turnNumber)) return;
    const valid = hasTurn &&
      [result.rootInfo?.winrate, result.rootInfo?.scoreLead, result.rootInfo?.visits].every(Number.isFinite) &&
      Array.isArray(result.moveInfos) && result.moveInfos.every(move => typeof move?.move === 'string');
    if (result.isDuringSearch !== true && (!valid || result.isDuringSearch !== false)) {
      const turnNumber = hasTurn ? result.turnNumber : query.turns.size === 1 ? query.turns.values().next().value : undefined;
      const turn = turnNumber === undefined ? '' : ' for turn ' + turnNumber;
      this.terminate(query.id);
      this.emit('queryError', { id: query.id, turnNumber, message: 'KataGo returned a malformed final result' + turn + '.' });
      return;
    }
    if (valid) this.emit('analysis', analysisPayload(result, query.id));
    if (result.isDuringSearch === false) {
      query.turns.delete(result.turnNumber);
      if (!query.turns.size) {
        this.queries.delete(result.id);
        this.clients.delete(query.id);
      }
    }
  }

  onClose(process, code, signal) {
    if (this.process !== process) return;
    this.process = null;
    const reason = process.failure || `KataGo exited (${signal || code}).`;
    const interrupted = [...this.clients.keys()];
    this.clients.clear();
    this.queries.clear();
    if (process.stopping) {
      for (const id of interrupted) this.emit('queryError', { id, message: 'KataGo is restarting.' });
      return;
    }
    if (process.started && Date.now() - process.started > 30000) this.failures = 0;
    this.failures += 1;
    const diagnostics = process.diagnostics.trim();
    const retry = this.failures <= 3;
    this.status('error', [reason, retry ? 'Retrying automatically.' : '', diagnostics].filter(Boolean).join(' '));
    for (const id of interrupted) this.emit('queryError', { id, message: reason });
    if (retry) {
      this.restartTimer = setTimeout(() => {
        this.restartTimer = null;
        this.launch();
      }, 1000 * 2 ** (this.failures - 1));
      this.restartTimer.unref();
    }
  }

  async stop() {
    clearTimeout(this.restartTimer);
    this.restartTimer = null;
    const process = this.process;
    if (!process) return;
    process.stopping = true;
    clearTimeout(process.startupTimer);
    process.child.stdin.end();
    const kill = setTimeout(() => process.child.kill(), 2500);
    try { await process.closed; } finally { clearTimeout(kill); }
  }
}

module.exports = { KataGo, toKataGoQuery, clientId };
