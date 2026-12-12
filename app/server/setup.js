'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const childProcess = require('node:child_process');
const { promisify } = require('node:util');
const { Readable, Transform } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const readline = require('node:readline');
const { ENGINE_DIR, INSTALL_FILE, MANAGED_EXECUTABLE, FALLBACK_EXECUTABLE, MANAGED_MODEL, DEFAULTS, atomicWrite, installedEngine } = require('./config');

const run = promisify(childProcess.execFile);
const VERSION_TIMEOUT = process.platform === 'darwin' ? 60000 : 15000;
const VERSION = '1.18.1';
const MODEL = 'kata1-b18c384nbt-s9996604416-d4316597426.bin.gz';
const MODEL_URL = 'https://media.katagotraining.org/uploaded/networks/models/kata1/' + MODEL;
const MODEL_HASH = '9d7a6afed8ff5b74894727e156f04f0cd36060a24824892008fbb6e0cba51f1d';
const GPU_DATA_DIR = path.join(ENGINE_DIR, 'KataGoData');
const ARCHIVES = {
  win32: {
    opencl: '12896c7dd4c418166e17748d3a053cc4b7be72e103f68ff793c3fdc6cb6f3b22',
    eigen: 'e299cde01e8394bdb756a627a56fd9fe433f79a5179c8546888d380241796f04',
  },
  linux: {
    opencl: 'dfe6284970c81f4708cb0738e0d88c2606e28dcdbddc0089394bf832888f62d8',
    eigen: 'd5ba96836e3dd1040d743b8a1434bdb70fbc257b403070033b16028019f00783',
  },
};

async function download(url, destination, checksum, onBytes, signal) {
  const timeout = AbortSignal.timeout(10 * 60 * 1000);
  const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok) throw new Error(`Download failed (HTTP ${response.status}): ${url}`);
  const total = Number(response.headers.get('content-length')) || 0;
  const hash = createHash('sha256');
  let received = 0;
  onBytes(received, total);
  await pipeline(Readable.fromWeb(response.body), new Transform({
    transform(chunk, encoding, callback) {
      received += chunk.length;
      hash.update(chunk);
      onBytes(received, total);
      callback(null, chunk);
    },
  }), fs.createWriteStream(destination, { flags: 'wx' }));
  const actual = hash.digest('hex');
  if (actual !== checksum) {
    throw new Error(`Checksum mismatch after ${received} bytes: expected ${checksum}, got ${actual}. ${url}`);
  }
}

async function usableModel(file, signal) {
  const hash = createHash('sha256');
  try {
    for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk);
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
  return hash.digest('hex') === MODEL_HASH;
}

function analysisConfig(backend, largeBoards, { mux = false } = {}) {
  // Independent positions fill the accelerator's batch even in short searches.
  // Keep the CPU budget unchanged on machines without GPU support.
  const accelerated = backend === 'metal' || backend === 'opencl';
  const hybrid = mux && backend === 'metal';
  return [
    'reportAnalysisWinratesAs = BLACK',
    'logToStderr = true',
    `numAnalysisThreads = ${accelerated ? 4 : 1}`,
    `maxBoardSizeForNNBuffer = ${largeBoards ? 25 : 19}`,
    ...(backend === 'opencl' ? [
      'openclReTunePerBoardSize = true',
      `homeDataDir = ${GPU_DATA_DIR.replaceAll('\\', '/')}`,
    ] : []),
    `numSearchThreadsPerAnalysisThread = ${DEFAULTS.numThreads}`,
    // KataGo's Metal pipeline overlaps two GPU and two Core ML queues.
    // Half-size batches let the next worker start while another is in flight.
    ...(hybrid ? [
      'numNNServerThreadsPerModel = 4',
      'metalDeviceToUseThread0 = 0', 'metalDeviceToUseThread1 = 0',
      'metalDeviceToUseThread2 = 100', 'metalDeviceToUseThread3 = 100',
    ] : []),
    `nnMaxBatchSize = ${hybrid ? 8 : backend === 'eigen' ? 4 : 16}`,
    'nnCacheSizePowerOfTwo = 18',
    'nnMutexPoolSizePowerOfTwo = 14',
    `maxVisits = ${DEFAULTS.maxVisits}`,
    '',
  ].join('\n');
}

async function identify(executable, signal) {
  const { stdout } = await promisify(childProcess.execFile)(executable, ['version'], {
    windowsHide: true, timeout: VERSION_TIMEOUT, killSignal: 'SIGKILL', signal,
  }).catch(error => {
    if (error.killed && error.code === null && error.signal === 'SIGKILL' && !signal?.aborted) {
      throw new Error(`KataGo version probe timed out after ${VERSION_TIMEOUT / 1000} seconds: ${executable}`, { cause: error });
    }
    throw error;
  });
  const version = stdout.match(/KataGo v([^\s]+)/i)?.[1];
  if (!version) throw new Error(`Could not identify KataGo at ${executable}.`);
  const backend = stdout.match(/Using (OpenCL|CUDA|Eigen|Metal)/i)?.[1].toLowerCase();
  return { version, backend: backend || 'cpu' };
}

async function extractArchive(archive, directory, signal) {
  const options = { windowsHide: true, timeout: 60000, signal };
  if (process.platform === 'win32') {
    await run('tar.exe', ['-xf', archive, '-C', directory], options);
    return;
  }
  try {
    await run('unzip', ['-q', archive, '-d', directory], options);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    try {
      await run('bsdtar', ['-xf', archive, '-C', directory], options);
    } catch (fallback) {
      if (fallback.code !== 'ENOENT') throw fallback;
      throw new Error('KataGo setup on Linux requires unzip or bsdtar.');
    }
  }
}

function probe(executable, config, model, onTune, signal) {
  return new Promise((resolve, reject) => {
    const child = childProcess.spawn(executable, ['analysis', '-config', config, '-model', model],
      { cwd: ENGINE_DIR, windowsHide: true, signal });
    const stderr = readline.createInterface({ input: child.stderr });
    const stdout = readline.createInterface({ input: child.stdout });
    let diagnostics = '';
    let tuningFile;
    let failure;
    let analyzed = false;
    let timer;
    function setTimeoutFor(ms) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        failure = new Error(`KataGo startup test timed out. ${diagnostics.trim()}`);
        child.kill();
      }, ms);
    }
    setTimeoutFor(90000);
    stderr.on('line', line => {
      diagnostics = (diagnostics + line + '\n').slice(-3000);
      tuningFile = line.match(/(?:saved results to|loaded tuning parameters from):\s*(.+)$/i)?.[1] ?? tuningFile;
      if (/performing autotuning|beginning gpu tuning|^tuning /i.test(line)) {
        onTune(line.trim());
        setTimeoutFor(5 * 60 * 1000);
      }
    });
    stdout.on('line', line => {
      try {
        const result = JSON.parse(line);
        if (result.error) failure = new Error(`KataGo startup test: ${result.error}`);
        if (result.id === 'setup-probe' && result.rootInfo?.visits >= 1) analyzed = true;
      } catch { /* Some builds log to stdout before emitting JSON. */ }
    });
    child.on('error', error => { failure = error; });
    child.stdin.on('error', () => {});
    child.on('close', code => {
      clearTimeout(timer);
      stderr.close();
      stdout.close();
      if (failure) reject(failure);
      else if (code === 0 && analyzed) resolve();
      else reject(Object.assign(new Error(`KataGo startup test failed (exit ${code}). ${diagnostics.trim()}`), { tuningFile }));
    });
    child.stdin.end(JSON.stringify({
      id: 'setup-probe', boardXSize: 19, boardYSize: 19,
      moves: [], rules: 'japanese', komi: 6.5, maxVisits: 2,
    }) + '\n');
  });
}

async function reduceOpenClWorkGroup(error) {
  if (!error.message.includes('CL_OUT_OF_RESOURCES') || !error.tuningFile) return false;
  const expected = await fsp.realpath(path.join(GPU_DATA_DIR, 'opencltuning')).catch(() => null);
  const file = await fsp.realpath(error.tuningFile.trim()).catch(() => null);
  if (!file || path.dirname(file) !== expected || !/^tune13_.+\.txt$/.test(path.basename(file))) return false;
  const original = await fsp.readFile(file, 'utf8');
  if (!/^VERSION=13\r?$/m.test(original)) return false;
  // The standalone transform can tune at 1024 work items. The fused transform
  // uses more registers and can fail to launch at that size on older GPUs.
  const adjusted = original.replace(/\btransLocalSize0=(\d+) transLocalSize1=(\d+)/g, (entry, x, y) => {
    if (Number(x) * Number(y) <= 512) return entry;
    return `transLocalSize0=${Number(x) / 2} transLocalSize1=${y}`;
  });
  if (adjusted === original) return false;
  await atomicWrite(file, adjusted);
  return true;
}

async function setup(onProgress = () => {}, signal, { repair = false } = {}) {
  const install = installedEngine();
  if (!repair && install && await usableModel(install.model, signal)) {
    onProgress({ stage: 'Installed', progress: 1 });
    return install;
  }
  await fsp.mkdir(ENGINE_DIR, { recursive: true });
  const temporary = await fsp.mkdtemp(path.join(ENGINE_DIR, 'setup-'));
  const progress = (stage, value, extra = {}) => onProgress({ stage, progress: value, ...extra });
  const track = (stage, start, end) => (bytes, total) =>
    progress(stage, start + (total ? Math.min(bytes / total, 1) : 0) * (end - start), { bytes, total });
  try {
    const bundled = !MANAGED_EXECUTABLE && process.arch === 'x64' && ARCHIVES[process.platform];
    let systemExecutable = MANAGED_EXECUTABLE;
    if (!bundled && !systemExecutable) {
      if (process.platform === 'darwin') {
        try {
          const { stdout } = await run('brew', ['--prefix'], { timeout: 10000, signal });
          progress('Installing KataGo with Homebrew', 0.02);
          await run('brew', ['install', 'katago'], { timeout: 20 * 60 * 1000, signal });
          systemExecutable = path.join(stdout.trim(), 'bin', 'katago');
        } catch (error) {
          throw new Error(`KataGo setup on macOS requires Homebrew. ${error.message}`, { cause: error });
        }
      } else {
        throw new Error(`No bundled KataGo for ${process.platform}/${process.arch}. Set the executable, model, and config paths in Settings.`);
      }
    }
    const model = MANAGED_MODEL ?? path.join(ENGINE_DIR, MODEL);
    if (!await usableModel(model, signal)) {
      if (MANAGED_MODEL) throw new Error('The packaged KataGo model is missing or damaged. Extract or reinstall OpenGo again.');
      const tempModel = path.join(temporary, MODEL);
      await download(MODEL_URL, tempModel, MODEL_HASH, track('Downloading KataGo network', 0.05, 0.75), signal);
      await fsp.rename(tempModel, model);
    }
    const failures = [];
    const candidates = bundled ? ['opencl', 'eigen'] : ['system'];
    if (FALLBACK_EXECUTABLE) {
      candidates[0] = 'primary';
      if (process.platform === 'darwin') candidates.push('gpu-only');
      candidates.push('fallback');
    }
    for (const candidate of candidates) {
      signal?.throwIfAborted();
      const directory = path.join(ENGINE_DIR, `${candidate}-${path.basename(temporary)}`);
      let installed = false;
      try {
        let executable = candidate === 'fallback' ? FALLBACK_EXECUTABLE : systemExecutable;
        await fsp.mkdir(directory);
        if (bundled) {
          const platform = process.platform === 'win32' ? 'windows' : 'linux';
          const name = `katago-v${VERSION}-${candidate}-${platform}-x64+bs50.zip`;
          const url = `https://github.com/lightvector/KataGo/releases/download/v${VERSION}/${encodeURIComponent(name)}`;
          const archive = path.join(temporary, name);
          const stage = candidate === 'eigen' ? 'Downloading CPU fallback' : 'Downloading KataGo OpenCL';
          await download(url, archive, bundled[candidate], track(stage, 0.76, 0.86), signal);
          progress(`Extracting KataGo ${candidate}`, 0.87);
          await extractArchive(archive, directory, signal);
          executable = path.join(directory, platform === 'windows' ? 'katago.exe' : 'katago');
        }
        const info = await identify(executable, signal);
        const config = path.join(directory, 'analysis.cfg');
        const mux = candidate === 'primary' && info.backend === 'metal';
        await fsp.writeFile(config, analysisConfig(info.backend, Boolean(bundled), { mux }));
        progress(`Testing KataGo ${info.backend}`, 0.9);
        const test = () => probe(executable, config, model, line => {
          if (info.backend === 'opencl') progress('Tuning OpenCL (first run)', 0.95, { detail: line });
        }, signal);
        try {
          await test();
        } catch (error) {
          if (info.backend !== 'opencl' || !await reduceOpenClWorkGroup(error)) throw error;
          progress('Retrying OpenCL with a smaller work group', 0.97);
          await test();
        }
        signal?.throwIfAborted();
        const result = { ...info, executable, model, config };
        if (FALLBACK_EXECUTABLE) result.slot = candidate === 'fallback' ? 'fallback' : 'primary';
        await atomicWrite(INSTALL_FILE, JSON.stringify(result, null, 2) + '\n');
        installed = true;
        progress('Installed', 1);
        return result;
      } catch (error) {
        signal?.throwIfAborted();
        failures.push(`${candidate}: ${error.message}`);
        await atomicWrite(path.join(ENGINE_DIR, 'setup-error.log'), failures.join('\n') + '\n')
          .catch(writeError => console.error(`Could not write setup diagnostics: ${writeError.message}`));
        if (candidate === 'primary' && process.platform === 'darwin') {
          progress('Testing Metal without the Neural Engine', 0.86);
        } else if ((candidate !== 'fallback' && FALLBACK_EXECUTABLE) || candidate === 'opencl') {
          progress('GPU unavailable. Testing CPU fallback', 0.76, { detail: error.message });
        }
      } finally {
        if (!installed) {
          await fsp.rm(directory, { recursive: true, force: true, maxRetries: 3 })
            .catch(error => console.error(`Could not clear failed KataGo installation: ${error.message}`));
        }
      }
    }
    throw new Error(failures.join('\n'));
  } finally {
    await fsp.rm(temporary, { recursive: true, force: true });
  }
}

if (require.main === module) {
  let last = '';
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => controller.abort());
  setup(({ stage, bytes, total, detail }) => {
    const suffix = total ? ` (${Math.floor(bytes / total * 10) * 10}%)` : '';
    const line = stage + suffix + (detail ? `: ${detail}` : '');
    if (line !== last) {
      console.log(line);
      last = line;
    }
  }, controller.signal).then(install => console.log(`KataGo v${install.version} (${install.backend}) is ready.`), error => {
    console.error(`KataGo setup failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { setup, identify, analysisConfig };
