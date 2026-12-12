'use strict';

const { ServiceHttp, OnlineError, integer } = require('./online-transport');
const { randomUUID } = require('node:crypto');
const origin = 'https://www.dragongoserver.net';
const bad = message => new OnlineError(message, 502);
const views = new Set(['status', 'running', 'finished']);

// Quick Suite only. Keep credentials out of query strings, snapshots and logs.
// https://sourceforge.net/p/dragongoserver/dgs-main/ci/master/tree/specs/quick_suite.txt
class DragonSession {
  constructor(request) {
    this.request = request;
    this.disconnect();
  }
  disconnect() {
    this.http = new ServiceHttp(origin, this.request);
    this.name = '';
    this.ticket = null;
  }
  async call(path, form) {
    const response = await this.http.request(path, form ? { method: 'POST', form } : {});
    if (!response.ok) throw bad('Dragon Go Server returned HTTP ' + response.status + '.');
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength > 5 * 1024 * 1024) throw bad('The Dragon Go Server response was too large.');
    const charset = response.headers.get('content-type')?.match(/charset=([\w-]+)/i)?.[1];
    let decoder;
    try { decoder = new TextDecoder(charset || 'utf-8'); } catch { decoder = new TextDecoder(); }
    return decoder.decode(bytes);
  }
  async command(form) {
    const text = await this.call('/quick_do.php', { obj: 'game', ...form });
    let data;
    try { data = JSON.parse(text); } catch { throw bad('Unexpected DGS reply. Check the game on the official site.'); }
    if (data?.error === 'not_logged_in') {
      this.disconnect();
      throw new OnlineError('Sign in to Dragon Go Server again.', 401);
    }
    if (data?.error !== '') throw bad('DGS could not complete the request. ' + String(data?.error_msg || data?.error || '').slice(0, 180));
    return form.cmd === 'info' && data.game ? data.game : data;
  }
  async list(view) {
    if (!views.has(view)) throw new OnlineError('Choose a Dragon Go Server game list.', 400);
    const result = await this.command({ cmd: 'list', view, with: 'user_id', limit: 50, lstyle: 'json' });
    if (!Array.isArray(result.list_result) || result.list_result.some(g => !(+g?.id > 0))) throw bad('DGS did not return a game list.');
    const games = result.list_result.map(g => ({ id: +g.id, status: g.status, moves: +g.move_count,
      black: g.black_user?.handle, white: g.white_user?.handle, score: g.score,
      turn: g.move_color, mine: +g.my_id > 0 && +g.my_id === +g.move_uid,
      clock: (g.move_color === 'B' ? g.black_gameinfo : g.white_gameinfo)?.remtime }));
    return { games, view, more: !!+result.list_has_next };
  }
  async perform(body) {
    const action = body?.action;
    if (action === 'status') return {};
    if (action === 'logout') {
      try { if (this.name) await this.call('/login.php', { quick_mode: 1, logout: 1 }); }
      finally { this.disconnect(); }
      return {};
    }
    if (action === 'login') {
      if (this.name) throw new OnlineError('Sign out of DGS first.');
      const name = typeof body.username === 'string' && body.username.trim();
      if (!name || name.length > 80 || !body.password || typeof body.password !== 'string' || body.password.length > 256) {
        throw new OnlineError('Enter your DGS handle and password.', 400);
      }
      this.disconnect();
      try {
        await this.call('/login.php', { quick_mode: 1, userid: name, passwd: body.password });
        if (!this.http.cookies.size) throw new OnlineError('DGS did not confirm sign-in.', 401);
        const data = await this.list('status');
        this.name = name;
        return data;
      } catch (e) { this.disconnect(); throw e; }
    }
    if (action === 'list' && this.name) return this.list(body.view);
    const id = integer(body?.id, 1, 2147483647, 'DGS game number');
    if (action === 'open') {
      this.ticket = null;
      const info = this.name ? await this.command({ cmd: 'info', gid: id, with: 'user_id' }) : null;
      // Exclude private comments and conditional moves from saved records.
      const sgf = await this.call('/sgf.php?gid=' + id + '&owned_comments=N&quick_mode=1&no_cache=1');
      if (!/^\s*\(\s*;/.test(sgf)) throw bad('No public game record found. Check the DGS game number.');
      const result = { id, sgf, status: info?.status };
      if (+info?.id === id && info.game_type === 'GO' && ['PLAY', 'PASS'].includes(info.status) &&
        +info.my_id > 0 && +info.move_uid === +info.my_id && ['B','W'].includes(info.move_color) &&
        +info.size >= 2 && +info.size <= 25 && Number.isSafeInteger(+info.move_id) && +info.move_id >= 0) {
        this.ticket = { id, nonce: randomUUID(), moveId: +info.move_id, size: +info.size, player: +info.my_id };
        result.turn = { nonce: this.ticket.nonce, color: info.move_color, size: +info.size, count: +info.move_count };
      }
      return result;
    }
    if (action === 'move') {
      const t = this.ticket;
      if (!this.name || !t || id !== t.id || t.nonce !== body.nonce) throw new OnlineError('Reopen this game before moving.');
      const coord = typeof body.move === 'string' && body.move.toUpperCase();
      if (coord !== 'PASS' && (!/^[A-HJ-Z][1-9]\d?$/.test(coord) ||
        'ABCDEFGHJKLMNOPQRSTUVWXYZ'.indexOf(coord[0]) >= t.size || +coord.slice(1) > t.size)) {
        throw new OnlineError('Choose an intersection on the board.', 400);
      }
      this.ticket = null; // Never replay a move after timeout or double submission.
      const fresh = await this.command({ cmd: 'info', gid: id });
      if (+fresh.id !== id || +fresh.move_id !== t.moveId || +fresh.move_uid !== t.player ||
        +fresh.my_id !== t.player || !['PLAY','PASS'].includes(fresh.status)) {
        throw new OnlineError('The game changed. Reopen it before moving.');
      }
      await this.command({ cmd: 'move', gid: id, move_id: t.moveId, move: coord.toLowerCase() });
      return { sent: true };
    }
    throw new OnlineError('Unknown DGS request.', 400);
  }
  async action(body) {
    if (this.busy) throw new OnlineError('Wait for the current DGS request.');
    this.busy = true;
    try { return { ...await this.perform(body), name: this.name }; }
    finally { this.busy = false; }
  }
}
module.exports = { DragonSession };
