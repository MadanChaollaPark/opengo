'use strict';

class OnlineError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.status = status;
  }
}

function integer(value, min, max, label) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new OnlineError(`Enter a valid ${label}.`, 400);
  }
  return value;
}

class ServiceHttp {
  constructor(origin, request = globalThis.fetch) {
    this.origin = origin;
    this.fetch = request;
    this.cookies = new Map();
  }

  async request(path, { method = 'GET', json, form, headers, timeout = 10000, signal } = {}) {
    const url = new URL(path, this.origin);
    if (url.origin !== this.origin) throw new OnlineError('Invalid service URL.', 400);
    const params = new Headers(headers);
    if (this.cookies.size) params.set('Cookie', [...this.cookies].map(([name, value]) => name + '=' + value).join('; '));
    if (json !== undefined) params.set('Content-Type', 'application/json');
    if (form !== undefined) params.set('Content-Type', 'application/x-www-form-urlencoded');
    const limit = AbortSignal.timeout(timeout);
    let response;
    try {
      response = await this.fetch(url, { method, headers: params, redirect: 'manual',
        signal: signal ? AbortSignal.any([limit, signal]) : limit,
        body: json !== undefined ? JSON.stringify(json) : form === undefined ? undefined : new URLSearchParams(form),
      });
    } catch {
      throw new OnlineError('Could not reach the game service.', 502);
    }
    for (const cookie of response.headers.getSetCookie?.() ?? []) {
      const pair = cookie.split(';', 1)[0];
      const separator = pair.indexOf('=');
      if (separator < 1) continue;
      const name = pair.slice(0, separator);
      const value = pair.slice(separator + 1);
      if (!value || /;\s*Max-Age=0\b/i.test(cookie)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    return response;
  }
}

function openSocket(url, makeSocket = address => new WebSocket(address)) {
  return new Promise((resolve, reject) => {
    let socket;
    try { socket = makeSocket(url); }
    catch { reject(new OnlineError('Could not open the game connection.', 502)); return; }
    const timer = setTimeout(() => failure(), 10000);
    function cleanup() {
      clearTimeout(timer);
      socket.removeEventListener('open', opened);
      socket.removeEventListener('error', failure);
      socket.removeEventListener('close', failure);
    }
    function opened() {
      cleanup();
      resolve(socket);
    }
    function failure() {
      cleanup();
      socket.close();
      reject(new OnlineError('Could not connect to the game service.', 502));
    }
    socket.addEventListener('open', opened);
    socket.addEventListener('error', failure);
    socket.addEventListener('close', failure);
  });
}

module.exports = { integer, OnlineError, ServiceHttp, openSocket };
