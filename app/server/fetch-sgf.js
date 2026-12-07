'use strict';

const http = require('node:http');
const https = require('node:https');
const { lookup } = require('node:dns/promises');
const { BlockList, isIP } = require('node:net');

const MAX_BYTES = 5 * 1024 * 1024;
const nonPublic = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 3],
]) nonPublic.addSubnet(address, prefix);
for (const [address, prefix] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20],
]) nonPublic.addSubnet(address, prefix, 'ipv6');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');

function isPublicAddress(address) {
  const family = isIP(address);
  if (family === 4) return !nonPublic.check(address);
  return family === 6 && !address.includes('%') && globalV6.check(address, 'ipv6') && !nonPublic.check(address, 'ipv6');
}

class ImportError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function importUrl(raw, base) {
  let url;
  try { if (raw) url = new URL(raw, base); } catch {}
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new ImportError(400, 'Enter a public HTTP or HTTPS SGF URL without credentials.');
  }
  return url;
}

async function resolvePublic(url, signal) {
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(hostname);
  const addresses = family ? [{ address: hostname, family }] : await lookup(hostname, { all: true });
  signal.throwIfAborted();
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new ImportError(403, 'SGF URL must resolve to public IP addresses.');
  }
  return addresses[0];
}

function request(url, target, signal) {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http;
    const req = transport.get(url, {
      signal, agent: false, family: target.family,
      lookup: (_hostname, options, callback) => options.all
        ? callback(null, [target]) : callback(null, target.address, target.family),
    }, resolve);
    req.once('error', reject);
  });
}

async function readImport(raw, signal) {
  let url = importUrl(raw);
  for (let redirects = 0; ; redirects++) {
    const target = await resolvePublic(url, signal);
    const response = await request(url, target, signal);
    const { statusCode, headers } = response;
    try {
      if ([301, 302, 303, 307, 308].includes(statusCode) && headers.location) {
        if (redirects >= 4) throw new ImportError(502, 'The SGF URL redirected too many times.');
        url = importUrl(headers.location, url);
        continue;
      }
      if (statusCode < 200 || statusCode >= 300) {
        throw new ImportError(502, 'SGF download returned HTTP ' + statusCode + '.');
      }
      const tooLarge = () => new ImportError(413, 'SGF download is larger than 5 MB.');
      if (Number(headers['content-length']) > MAX_BYTES) throw tooLarge();
      const chunks = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > MAX_BYTES) throw tooLarge();
        chunks.push(chunk);
      }
      const name = url.pathname.split('/').at(-1) || 'Imported.sgf';
      return { bytes: Buffer.concat(chunks, size), name };
    } finally {
      if (!response.complete) response.destroy();
    }
  }
}

async function fetchSgf(raw) {
  const signal = AbortSignal.timeout(10000);
  let onTimeout;
  const deadline = new Promise((_, reject) => {
    onTimeout = () => reject(new ImportError(504, 'SGF download timed out.'));
    signal.addEventListener('abort', onTimeout, { once: true });
  });
  try {
    return await Promise.race([readImport(raw, signal), deadline]);
  } catch (error) {
    if (error instanceof ImportError) throw error;
    throw new ImportError(502, 'Could not download the SGF from that URL.');
  } finally {
    signal.removeEventListener('abort', onTimeout);
  }
}

module.exports = { fetchSgf, ImportError, isPublicAddress };
