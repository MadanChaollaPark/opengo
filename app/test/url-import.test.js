'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const { test } = require('node:test');
const { fetchSgf, isPublicAddress } = require('../server/fetch-sgf');

test('SGF import accepts only public IPv4 and IPv6 destinations', async () => {
  for (const address of ['1.1.1.1', '2606:4700::1111']) assert.equal(isPublicAddress(address), true, address);
  for (const address of [
    '127.0.0.2', '10.0.0.1', '100.64.0.1', '169.254.169.254', '172.16.1.1', '192.168.1.1',
    '198.18.0.1', '224.0.0.1', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fc00::1', '2002:7f00:1::',
  ]) assert.equal(isPublicAddress(address), false, address);
  for (const url of ['file:///foo.sgf', 'http://user@8.8.8.8/foo.sgf', '/relative']) {
    await assert.rejects(fetchSgf(url), { status: 400 });
  }
  for (const url of ['http://127.1/game.sgf', 'http://[::ffff:7f00:1]/game.sgf', 'http://localhost/game.sgf']) {
    await assert.rejects(fetchSgf(url), { status: 403 });
  }
});

function mockResponse(t, statusCode, headers, chunks = []) {
  const response = Object.assign(Readable.from(chunks), { statusCode, headers });
  const get = t.mock.method(http, 'get', (_url, _options, callback) => {
    queueMicrotask(() => callback(response));
    return new EventEmitter();
  });
  return { response, get };
}

test('SGF imports validate redirect destinations before connecting', async t => {
  const { get } = mockResponse(t, 302, { location: 'http://localhost/game.sgf' });
  await assert.rejects(fetchSgf('http://1.1.1.1/game.sgf'), { status: 403 });
  assert.equal(get.mock.callCount(), 1);
});

test('SGF imports enforce the size limit even without Content-Length', async t => {
  const { response } = mockResponse(t, 200, {}, [Buffer.alloc(5 * 1024 * 1024), Buffer.from('x')]);
  await assert.rejects(fetchSgf('http://1.1.1.1/game.sgf'), { status: 413 });
  assert.equal(response.destroyed, true);
});
