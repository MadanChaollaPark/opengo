'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const childProcess = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');
const config = require('../server/config');
const { KataGo } = require('../server/katago');

test('the version probe allows a macOS cold start, preserves Metal and names timeouts', async t => {
  let failure;
  const execFile = childProcess.execFile;
  t.after(() => { childProcess.execFile = execFile; });
  childProcess.execFile = (file, args, options, callback) => {
    assert.equal(file, 'fake-katago');
    assert.deepEqual(args, ['version']);
    assert.equal(options.timeout, process.platform === 'darwin' ? 60000 : 15000);
    assert.equal(options.killSignal, 'SIGKILL');
    callback(failure, { stdout: 'KataGo v1.18.2\nUsing Metal backend\n' });
  };
  const { identify } = require('../server/setup');
  assert.deepEqual(await identify('fake-katago'), { version: '1.18.2', backend: 'metal' });
  failure = Object.assign(new Error('Command failed'), { code: null, killed: true, signal: 'SIGKILL' });
  await assert.rejects(identify('fake-katago'),
    new RegExp(`version probe timed out after ${process.platform === 'darwin' ? 60 : 15} seconds: fake-katago`));
  failure = Object.assign(new Error('Not found'), { code: 'ENOENT' });
  await assert.rejects(identify('fake-katago'), { code: 'ENOENT' });
});

test('explicit repair stops a ready engine, runs setup once and restarts it', { timeout: 5000 }, async t => {
  const calls = [];
  let finish;
  const repairing = new Promise(resolve => { finish = resolve; });
  let didStart;
  const started = new Promise(resolve => { didStart = resolve; });
  t.mock.method(config, 'engineSettings', () => ({ model: 'fake-network', backend: 'metal', version: '1.18.2' }));
  t.mock.method(KataGo.prototype, 'start', function () {
    calls.push('start');
    this.status('ready', 'KataGo is ready.');
  });
  t.mock.method(KataGo.prototype, 'stop', async () => { calls.push('stop'); });
  t.mock.method(require('../server/setup'), 'setup', async (progress, signal, options) => {
    calls.push('repair');
    assert.deepEqual(options, { repair: true });
    progress({ stage: 'Testing KataGo metal', progress: 0.9 });
    didStart();
    await repairing;
  });
  const { createServer } = require('../server/server');
  const app = createServer();
  t.after(async () => { finish(); await app.close(); });
  app.startEngine();
  app.server.listen(0, '127.0.0.1');
  await once(app.server, 'listening');
  const base = `http://127.0.0.1:${app.server.address().port}/api/`;
  const getStatus = async () => (await fetch(base + 'status')).json();
  const setup = (query = '') => fetch(base + 'setup' + query, { method: 'POST' });
  assert.equal((await getStatus()).engine, 'ready');
  assert.equal((await setup()).status, 200);
  assert.deepEqual(calls, ['start']);
  assert.equal((await setup('?repair=1')).status, 200);
  await started;
  const status = await getStatus();
  assert.equal(status.engine, 'starting');
  assert.equal(status.setup.running, true);
  assert.equal(status.setup.stage, 'Testing KataGo metal');
  assert.deepEqual(calls, ['start', 'stop', 'repair']);
  assert.equal((await setup('?repair=1')).status, 200);
  finish();
  const deadline = Date.now() + 2000;
  let completed;
  do {
    completed = await getStatus();
    if (completed.engine === 'ready') break;
    await delay(10);
  } while (Date.now() < deadline);
  assert.equal(completed.engine, 'ready');
  assert.equal(completed.setup.running, false);
  assert.equal(completed.backend, 'metal');
  assert.deepEqual(calls, ['start', 'stop', 'repair', 'start']);
});

test('managed analysis batches independent positions on the GPU and bounds CPU work', () => {
  const { analysisConfig } = require('../server/setup');
  for (const backend of ['metal', 'opencl', 'eigen']) {
    const cfg = analysisConfig(backend, false);
    assert.match(cfg, /maxBoardSizeForNNBuffer = 19/);
    assert.match(cfg, /maxVisits = 125/);
    assert.equal(cfg.includes('homeDataDir'), backend === 'opencl');
    const value = key => Number(cfg.split('\n').find(row => row.startsWith(key + ' = ')).split(' = ')[1]);
    const workers = value('numAnalysisThreads');
    assert.equal(backend === 'eigen' ? workers === 1 : workers > 1, true);
    assert.ok(workers * value('numSearchThreadsPerAnalysisThread') <= value('nnMaxBatchSize'));
  }
  assert.match(analysisConfig('opencl', true), /maxBoardSizeForNNBuffer = 25/);
});

test('hybrid execution is opt-in and confined to Metal', () => {
  const { analysisConfig } = require('../server/setup');
  const cfg = analysisConfig('metal', false, { mux: true });
  assert.match(cfg, /numNNServerThreadsPerModel = 4/);
  assert.match(cfg, /nnMaxBatchSize = 8/);
  assert.match(cfg, /metalDeviceToUseThread3 = 100/);
  assert.doesNotMatch(analysisConfig('metal', false), /metalDeviceToUseThread/);
  assert.doesNotMatch(analysisConfig('opencl', false, { mux: true }), /metalDeviceToUseThread/);
});
