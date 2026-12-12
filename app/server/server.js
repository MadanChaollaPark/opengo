'use strict';

const http = require('node:http');
const fs = require('node:fs/promises');
const { realpath: { native: nativeRealpath } } = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { execFile } = require('node:child_process');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');
const config = require('./config');
const { APP_DIR, InputError, loadSettings, validateSettings, saveSettings, atomicWrite } = config;
const { KataGo, toKataGoQuery, clientId } = require('./katago');
const engineSetup = require('./setup');
const { fetchSgf, ImportError } = require('./fetch-sgf');
const { PandanetSession, PandanetError } = require('./pandanet');
const { OnlineError } = require('./online-transport');
const { DragonSession } = require('./dragon');
const { latestFoxGames, publicRecord } = require('./fox');
const { OgsSession } = require('./ogs');
const { PlayOkSession } = require('./playok');
const { KgsSession } = require('./kgs');

const WEB_DIR = path.join(APP_DIR, 'web');
// Darwin's native realpath restores the spelling stored on the filesystem.
const realpath = process.platform === 'darwin' ? promisify(nativeRealpath) : fs.realpath;
const JSON_LIMIT = 4 * 1024 * 1024;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.sgf': 'application/x-go-sgf; charset=utf-8',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

function readJson(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) {
    req.resume();
    throw new HttpError(415, 'Send a JSON body with Content-Type: application/json.');
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size <= JSON_LIMIT) chunks.push(chunk);
      else {
        chunks.length = 0;
        reject(new HttpError(413, 'JSON request is larger than 4 MB.'));
      }
    });
    req.on('error', reject);
    req.on('end', () => {
      if (size > JSON_LIMIT) return;
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new InputError('Request body is not valid JSON.')); }
    });
  });
}

function within(root, target) {
  const relative = path.relative(root, target);
  return relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative);
}

function diskPathKey(file) {
  return process.platform === 'win32' ? file.toLowerCase() : file;
}

function contentTag(hash) {
  return '"' + hash.digest('hex') + '"';
}

function diskVersion(stat) {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

async function diskFile(file, includeBytes = false) {
  const handle = await fs.open(file, 'r');
  try {
    const info = await handle.stat({ bigint: true });
    if (!info.isFile()) throw new HttpError(404, 'SGF file not found.');
    const hash = createHash('sha256');
    if (!includeBytes) {
      for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
      return { etag: contentTag(hash), mtime: Number(info.mtimeNs) / 1e6, version: diskVersion(info) };
    }
    if (info.size > JSON_LIMIT) throw new HttpError(413, 'SGF file is larger than 4 MB.');
    const bytes = await handle.readFile();
    return { base64: bytes.toString('base64'), etag: contentTag(hash.update(bytes)), mtime: Number(info.mtimeNs) / 1e6 };
  } finally {
    await handle.close();
  }
}

async function staticFile(req, res, url) {
  let name;
  try { name = decodeURIComponent(url.pathname); } catch { throw new HttpError(400, 'Malformed URL.'); }
  if (name === '/') name = '/index.html';
  if (/[\\:\x00]/.test(name) || name.split('/').some(segment => segment === '..' || segment.startsWith('.'))) {
    throw new HttpError(404, 'File not found.');
  }
  const root = await fs.realpath(WEB_DIR);
  const file = await fs.realpath(path.resolve(root, '.' + name));
  if (!within(root, file)) throw new HttpError(404, 'File not found.');
  const handle = await fs.open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new HttpError(404, 'File not found.');
    const etag = `"${stat.size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
    const headers = {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      'Last-Modified': stat.mtime.toUTCString(),
      ETag: etag,
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, headers).end();
    } else {
      res.writeHead(200, { ...headers, 'Content-Length': stat.size });
      if (req.method === 'HEAD') res.end();
      else await pipeline(handle.createReadStream({ autoClose: false }), res);
    }
  } finally {
    await handle.close();
  }
}

async function homePath(raw, { file = false, creating = false } = {}) {
  const home = await realpath(os.homedir());
  if (!raw && file) throw new InputError('An SGF file path is required.');
  if (raw?.includes('\0') || (process.platform === 'win32' && raw && /:/.test(raw.replace(/^[a-z]:/i, '')))) {
    throw new InputError('Invalid file path.');
  }
  const target = path.resolve(home, raw || '.');
  if (!within(home, target)) throw new HttpError(403, 'File access is limited to your home directory.');
  if (file && path.extname(target).toLowerCase() !== '.sgf') {
    throw new InputError('Choose a file with an .sgf extension.');
  }
  const existing = await realpath(creating ? path.dirname(target) : target);
  const resolved = creating ? path.join(existing, path.basename(target)) : existing;
  if (!within(home, resolved)) throw new HttpError(403, 'File access is limited to your home directory.');
  if (file && path.extname(resolved).toLowerCase() !== '.sgf') {
    throw new InputError('Choose a file with an .sgf extension.');
  }
  return { home, resolved };
}

async function saveDestination(file) {
  try {
    const entry = await fs.lstat(file);
    if (entry.isFile()) {
      if (process.platform !== 'darwin') return file;
      const existing = await realpath(file);
      if (path.dirname(existing) === path.dirname(file) && /\.sgf$/i.test(existing)) return existing;
    }
    throw new InputError('The save destination must be a regular SGF file.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return file;
  }
}

async function handleFiles(req, res, url, writes) {
  if (url.pathname === '/api/files' && req.method === 'GET') {
    const { home, resolved } = await homePath(url.searchParams.get('dir'));
    const entries = (await fs.readdir(resolved, { withFileTypes: true }))
      .filter(entry => entry.isDirectory() || (entry.isFile() && /\.sgf$/i.test(entry.name)))
      .map(entry => ({ name: entry.name, path: path.join(resolved, entry.name),
        type: entry.isDirectory() ? 'directory' : 'file' }))
      .sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
    return json(res, 200, { dir: resolved, parent: resolved === home ? null : path.dirname(resolved), entries });
  }
  if (url.pathname === '/api/file' && ['GET', 'PUT'].includes(req.method)) {
    const saving = req.method === 'PUT';
    const raw = url.searchParams.get('path');
    if (saving) {
      const body = await readJson(req);
      if (typeof body?.sgf !== 'string') throw new InputError('Provide the SGF contents in the sgf field.');
      const { resolved: target } = await homePath(raw, { file: true, creating: true });
      // Queue by canonical directory on macOS so case and normalization aliases
      // share a lock even before the destination has a name on disk.
      const lockKey = diskPathKey(process.platform === 'darwin' ? path.dirname(target) : target);
      const match = req.headers['if-match'];
      const onlyCreate = req.headers['if-none-match'] === '*';
      const operation = (writes.get(lockKey) ?? Promise.resolve()).catch(() => {}).then(async () => {
        const resolved = await saveDestination(target);
        const pathKey = diskPathKey(resolved);
        const readCurrent = () => diskFile(resolved).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        });
        const conflict = current => json(res, 409, { error: 'The disk file changed or already exists.',
          path: resolved, pathKey, etag: current?.etag ?? null, mtime: current?.mtime ?? null });
        const conflictError = Symbol('file conflict');
        try {
          await atomicWrite(resolved, body.sgf, {
            noReplace: onlyCreate,
            beforeReplace: match ? async () => {
              const current = await readCurrent();
              if (match !== current?.etag) throw conflictError;
              // Recheck the destination path after hashing the open handle.
              // Another process may have replaced the file during that read.
              const latest = await fs.lstat(resolved, { bigint: true }).catch(error => {
                if (error.code !== 'ENOENT') throw error;
                return null;
              });
              if (!latest?.isFile() || diskVersion(latest) !== current.version) throw conflictError;
            } : undefined,
          });
        } catch (error) {
          if (error === conflictError || (onlyCreate && error.code === 'EEXIST')) return conflict(await readCurrent());
          throw error;
        }
        const etag = contentTag(createHash('sha256').update(body.sgf, 'utf8'));
        const info = await fs.stat(resolved);
        const saved = process.platform === 'darwin' ? await realpath(resolved) : resolved;
        return json(res, 200, { ok: true, path: saved, pathKey: diskPathKey(saved), etag, mtime: info.mtimeMs });
      });
      writes.set(lockKey, operation);
      try { return await operation; }
      finally { if (writes.get(lockKey) === operation) writes.delete(lockKey); }
    }
    const { resolved } = await homePath(raw, { file: true });
    return json(res, 200, { path: resolved, pathKey: diskPathKey(resolved), name: path.basename(resolved), ...await diskFile(resolved, true) });
  }
  throw new HttpError(405, 'Method not allowed.');
}

function createServer({
  dragon = new DragonSession(),
  pandanet = new PandanetSession(), ogs = new OgsSession(), playok = new PlayOkSession(), kgs = new KgsSession(),
} = {}) {
  let settings = loadSettings();
  let mutation = Promise.resolve();
  let setupRun;
  const setupAbort = new AbortController();
  let shuttingDown = false;
  let status = {
    engine: 'missing', message: 'KataGo is not installed. Run setup to enable analysis.',
    katagoVersion: null, model: null, backend: process.platform === 'darwin' ? 'cpu' : 'opencl',
    setup: { running: false, progress: 0, stage: '' },
  };
  const connections = new Set();
  const fileWrites = new Map();
  const engine = new KataGo();

  function broadcast(event, payload) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const client of connections) {
      if (client.writableLength > 1024 * 1024) client.destroy();
      else client.write(frame);
    }
  }

  function update(change) {
    status = { ...status, ...change };
    broadcast('status', status);
  }

  engine.on('status', update);
  engine.on('analysis', result => broadcast('analysis', result));
  engine.on('queryError', error => broadcast('analysisError', error));

  function startEngine() {
    try {
      const options = config.engineSettings(settings);
      if (options) {
        update({ katagoVersion: options.version, model: path.basename(options.model), backend: options.backend,
          setup: { running: false, progress: 1, stage: 'Installed' } });
        engine.start(options);
      } else {
        update({ engine: 'missing', message: 'KataGo is not installed. Run setup to enable analysis.' });
      }
      return Boolean(options);
    } catch (error) {
      update({ engine: 'error', message: error.message });
      return true;
    }
  }

  function startSetup(repair = false) {
    if (setupRun || shuttingDown) return;
    if (!repair && status.engine === 'ready') {
      update({ setup: { running: false, progress: 1, stage: 'Installed' } });
      return;
    }
    update({ engine: 'starting', message: 'Preparing KataGo setup…',
      setup: { running: true, progress: 0, stage: 'Preparing' } });
    let nextUpdate = 0;
    let lastStage;
    const beforeSetup = repair ? mutation.then(() => engine.stop()) : Promise.resolve();
    if (repair) mutation = beforeSetup.catch(() => {});
    setupRun = beforeSetup.then(() => {
      setupAbort.signal.throwIfAborted();
      return engineSetup.setup(({ stage, progress, bytes, total, detail }) => {
        if (stage === lastStage && Date.now() < nextUpdate && progress < 1) return;
        nextUpdate = Date.now() + 125;
        lastStage = stage;
        const transferred = total ? ` (${(bytes / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MiB)` : '';
        const message = stage.includes('fallback') || stage.startsWith('OpenCL unavailable')
          ? stage + (detail ? ' ' + detail : transferred) : stage + transferred;
        update({ message, setup: { running: true, progress, stage } });
      }, setupAbort.signal, { repair });
    }).then(() => {
      const operation = mutation.then(async () => {
        if (shuttingDown) return;
        if (!repair) await engine.stop();
        if (!shuttingDown) {
          update({ setup: { running: false, progress: 1, stage: 'Installed' } });
          startEngine();
        }
      });
      mutation = operation.catch(() => {});
      return operation;
    }).catch(error => {
      if (shuttingDown) return;
      update({ engine: 'error', message: `KataGo setup failed: ${error.message}`,
        setup: { running: false, progress: status.setup.progress, stage: 'Failed' } });
    }).finally(() => { setupRun = null; });
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const host = req.headers.host;
      if (!/^(?:127\.0\.0\.1|localhost)(?::\d+)?$/i.test(host || '')) {
        throw new HttpError(403, 'Use the local GoBan Studio address.');
      }
      if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new HttpError(400, 'Invalid request target.');
      let url;
      try { url = new URL(req.url, `http://${host}`); }
      catch { throw new HttpError(400, 'Invalid request URL.'); }
      const method = req.method;
      if (!url.pathname.startsWith('/api/')) {
        if (!['GET', 'HEAD'].includes(method)) throw new HttpError(405, 'Method not allowed.');
        return await staticFile(req, res, url);
      }
      const origin = req.headers.origin;
      if ((origin && origin !== url.origin) || req.headers['sec-fetch-site'] === 'cross-site' ||
          req.headers['sec-fetch-site'] === 'same-site') {
        throw new HttpError(403, 'Cross-origin API requests are disabled.');
      }
      if (shuttingDown) throw new HttpError(503, 'GoBan Studio is shutting down.');
      switch (url.pathname) {
        case '/api/dragon':
          if (method === 'POST') return json(res, 200, await dragon.action(await readJson(req)));
          break;
        case '/api/record':
          if (method === 'GET') return json(res, 200, await publicRecord(url.searchParams.get('site'), url.searchParams.get('id')));
          break;
        case '/api/fox':
          if (method === 'GET') return json(res, 200, { games: await latestFoxGames() });
          break;
        case '/api/pandanet':
          if (method === 'GET') return json(res, 200, pandanet.snapshot());
          if (method === 'POST') {
            await pandanet.action(await readJson(req));
            return json(res, 200, pandanet.snapshot());
          }
          break;
        case '/api/ogs':
          if (method === 'GET') return json(res, 200, ogs.snapshot());
          if (method === 'POST') {
            const extra = await ogs.action(await readJson(req), url.origin);
            return json(res, 200, { ...ogs.snapshot(), ...extra });
          }
          break;
        case '/api/playok':
          if (method === 'GET') return json(res, 200, playok.snapshot());
          if (method === 'POST') {
            await playok.action(await readJson(req));
            return json(res, 200, playok.snapshot());
          }
          break;
        case '/api/kgs':
          if (method === 'GET') return json(res, 200, kgs.snapshot());
          if (method === 'POST') {
            await kgs.action(await readJson(req));
            return json(res, 200, kgs.snapshot());
          }
          break;
        case '/api/status':
          if (method === 'GET') return json(res, 200, status);
          break;
        case '/api/fetch':
          if (method === 'GET') {
            const { bytes, name } = await fetchSgf(url.searchParams.get('url'));
            return json(res, 200, { name, base64: bytes.toString('base64') });
          }
          break;
        case '/api/setup':
          if (method === 'POST') {
            startSetup(url.searchParams.get('repair') === '1');
            return json(res, 200, { ok: true });
          }
          break;
        case '/api/settings':
          if (method === 'GET') return json(res, 200, settings);
          if (method === 'PUT') {
            const change = validateSettings(await readJson(req));
            const operation = mutation.then(async () => {
              const next = { ...settings, ...change };
              const restart = ['katagoPath', 'model', 'configPath', 'numThreads'].some(key => settings[key] !== next[key]);
              if (restart) config.engineSettings(next);
              await saveSettings(next);
              settings = next;
              if (restart) {
                update({ engine: 'starting', message: 'Restarting KataGo with updated settings…' });
                await engine.stop();
                if (!status.setup.running && !shuttingDown) startEngine();
              }
              return next;
            });
            mutation = operation.catch(() => {});
            return json(res, 200, await operation);
          }
          break;
        case '/api/analyze':
          if (method === 'POST') {
            const query = toKataGoQuery(await readJson(req), settings);
            if (status.engine !== 'ready') throw new HttpError(503, status.message);
            try { engine.submit(query); } catch (error) { throw new HttpError(503, error.message); }
            return json(res, 200, { ok: true });
          }
          break;
        case '/api/terminate':
          if (method === 'POST') {
            const body = await readJson(req);
            if (body?.all === true) engine.terminate();
            else engine.terminate(clientId(body?.id));
            return json(res, 200, { ok: true });
          }
          break;
        case '/api/events':
          if (method === 'GET') {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive', 'X-Accel-Buffering': 'no',
            });
            connections.add(res);
            res.on('close', () => connections.delete(res));
            res.write(`retry: 2000\nevent: status\ndata: ${JSON.stringify(status)}\n\n`);
            return;
          }
          break;
        case '/api/files':
        case '/api/file':
          return await handleFiles(req, res, url, fileWrites);
        default:
          throw new HttpError(404, 'API endpoint not found.');
      }
      throw new HttpError(405, 'Method not allowed.');
    } catch (error) {
      if (res.headersSent || res.destroyed) {
        if (!res.destroyed) res.destroy();
        return;
      }
      if (error instanceof HttpError || error instanceof ImportError || error instanceof PandanetError || error instanceof OnlineError) {
        return json(res, error.status, { error: error.message });
      }
      if (error instanceof InputError) return json(res, 400, { error: error.message });
      if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(error.code)) return json(res, 404, { error: 'File not found.' });
      if (['EACCES', 'EPERM'].includes(error.code)) return json(res, 403, { error: 'Permission denied.' });
      console.error(error);
      return json(res, 500, { error: 'GoBan Studio encountered an internal error.' });
    }
  });

  const heartbeat = setInterval(() => {
    for (const client of connections) {
      if (client.writableLength > 1024 * 1024) client.destroy();
      else client.write(': heartbeat\n\n');
    }
  }, 15000);
  heartbeat.unref();

  async function close() {
    shuttingDown = true;
    dragon.disconnect();
    pandanet.disconnect();
    ogs.disconnect();
    playok.disconnect();
    const closeKgs = kgs.close();
    clearInterval(heartbeat);
    for (const client of connections) client.end();
    const drained = new Promise(resolve => server.close(resolve));
    const forceClose = setTimeout(() => server.closeAllConnections(), 5000);
    drained.then(() => clearTimeout(forceClose));
    setupAbort.abort();
    await mutation;
    await setupRun;
    await engine.stop();
    await closeKgs;
    await drained;
  }

  return { server, startEngine, startSetup, close };
}

function openBrowser(url) {
  const [executable, args] = process.platform === 'win32'
    ? ['rundll32.exe', ['url.dll,FileProtocolHandler', url]]
    : [process.platform === 'darwin' ? 'open' : 'xdg-open', [url]];
  execFile(executable, args, { windowsHide: true }, error => {
    if (error) console.error(`Could not open the browser. Visit ${url}`);
  });
}

if (require.main === module) {
  const port = Number(process.env.PORT || 7171);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('PORT must be an integer from 1 to 65535.');
    process.exitCode = 1;
  } else {
    const app = createServer();
    app.server.on('error', error => {
      console.error(`Could not listen on 127.0.0.1:${port}. ${error.message}`);
      process.exitCode = 1;
    });
    app.server.listen(port, '127.0.0.1', () => {
      const url = `http://127.0.0.1:${port}`;
      console.log(`GoBan Studio is running at ${url}`);
      const hasEngine = app.startEngine();
      if (!hasEngine && process.argv.includes('--setup')) app.startSetup();
      if (process.argv.includes('--open')) openBrowser(url);
    });
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      app.close().then(() => process.exit(0), error => {
        console.error(error);
        process.exit(1);
      });
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  }
}

module.exports = { createServer };
