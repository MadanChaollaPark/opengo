'use strict';

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const APP_DIR = path.resolve(__dirname, '..');
const STATE_DIR = process.env.OPENGO_STATE_DIR ? path.resolve(process.env.OPENGO_STATE_DIR) : APP_DIR;
const ENGINE_DIR = path.join(STATE_DIR, 'engine');
const SETTINGS_FILE = path.join(STATE_DIR, 'data', 'settings.json');
const MANAGED_EXECUTABLE = process.env.OPENGO_KATAGO_EXECUTABLE
  ? path.resolve(process.env.OPENGO_KATAGO_EXECUTABLE) : null;
const FALLBACK_EXECUTABLE = MANAGED_EXECUTABLE && process.env.OPENGO_KATAGO_FALLBACK
  ? path.resolve(process.env.OPENGO_KATAGO_FALLBACK) : null;
const MANAGED_MODEL = MANAGED_EXECUTABLE && process.env.OPENGO_KATAGO_MODEL
  ? path.resolve(process.env.OPENGO_KATAGO_MODEL) : null;
// Keep legacy installations intact. The desktop profile records the tested
// backend, but executable/model paths are resolved again after a move.
const INSTALL_FILE = path.join(ENGINE_DIR, FALLBACK_EXECUTABLE ? 'desktop-v1.json' : 'install.json');
const RULES = ['japanese', 'chinese', 'korean', 'aga', 'tromp-taylor', 'new-zealand'];
const DEFAULTS = Object.freeze({
  maxVisits: 125,
  maxTime: 10,
  numThreads: 4,
  model: '',
  katagoPath: '',
  configPath: '',
  rules: 'japanese',
});

class InputError extends Error {}

function numberField(value, field, min, max, integer = false) {
  if (!Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
    throw new InputError(`${field} must be ${integer ? 'an integer' : 'a number'} from ${min} to ${max}.`);
  }
  return value;
}

function validateSettings(data) {
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new InputError('Settings must be a JSON object.');
  }
  const result = {};
  for (const key of Object.keys(DEFAULTS)) {
    if (!Object.hasOwn(data, key)) continue;
    const value = data[key];
    if (key === 'maxVisits') numberField(value, key, 1, 10000000, true);
    else if (key === 'maxTime') numberField(value, key, 0, 86400);
    else if (key === 'numThreads') numberField(value, key, 1, 64, true);
    else if (key === 'rules') {
      if (!RULES.includes(value)) throw new InputError(`rules must be one of ${RULES.join(', ')}.`);
    } else if (typeof value !== 'string' || value.length > 4096 || /[\x00-\x1f]/.test(value)) {
      throw new InputError(`${key} must be a file path or an empty string.`);
    }
    result[key] = value;
  }
  return result;
}

function loadSettings() {
  try {
    return { ...DEFAULTS, ...validateSettings(JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))) };
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`Could not read settings: ${error.message}`);
    return { ...DEFAULTS };
  }
}

async function atomicWrite(file, content, { beforeReplace, noReplace = false } = {}) {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${randomUUID()}.tmp`;
  const existing = noReplace || process.platform === 'win32' ? null : await fsp.lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  const mode = existing?.isFile() ? existing.mode & 0o777 : undefined;
  try {
    await fsp.writeFile(temp, content, { flag: 'wx', mode: mode === undefined ? 0o666 : mode & 0o600 });
    if (mode !== undefined) await fsp.chmod(temp, mode);
    await beforeReplace?.();
    if (noReplace) await fsp.link(temp, file);
    else await fsp.rename(temp, file);
  } finally {
    await fsp.rm(temp, { force: true });
  }
}

function saveSettings(settings) {
  return atomicWrite(SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`);
}

function installedEngine() {
  try {
    const install = JSON.parse(fs.readFileSync(INSTALL_FILE, 'utf8'));
    if (FALLBACK_EXECUTABLE && !['primary', 'fallback'].includes(install.slot)) return null;
    if (MANAGED_EXECUTABLE) install.executable = FALLBACK_EXECUTABLE && install.slot === 'fallback'
      ? FALLBACK_EXECUTABLE : MANAGED_EXECUTABLE;
    if (MANAGED_MODEL) install.model = MANAGED_MODEL;
    if ([install.executable, install.model, install.config].every(file => fs.statSync(file).isFile())) {
      return install;
    }
  } catch { /* Setup may not have completed yet. */ }
  return null;
}

function engineSettings(settings) {
  const install = installedEngine();
  const resolve = (value, fallback) => value ? path.resolve(value) : fallback;
  const executable = resolve(settings.katagoPath, install?.executable);
  const model = resolve(settings.model, install?.model);
  const config = resolve(settings.configPath, install?.config);
  for (const [label, file] of Object.entries({ executable, model, config })) {
    if (file && !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
      throw new InputError(`KataGo ${label} does not exist: ${file}`);
    }
  }
  if (!executable || !model || !config) return null;
  return { executable, model, config, backend: executable === install?.executable ? install.backend : 'cpu',
    version: executable === install?.executable ? install.version : null, numThreads: settings.numThreads };
}

module.exports = {
  APP_DIR, ENGINE_DIR, INSTALL_FILE, MANAGED_EXECUTABLE, FALLBACK_EXECUTABLE, MANAGED_MODEL, RULES, DEFAULTS, InputError, numberField,
  loadSettings, validateSettings, saveSettings, atomicWrite, installedEngine, engineSettings,
};
