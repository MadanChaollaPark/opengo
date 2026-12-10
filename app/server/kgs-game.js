'use strict';

const player = (value, fallback = '') => ({
  name: value?.name ?? fallback,
  rank: value?.rank && !['?', '-'].includes(value.rank) ? value.rank : '',
});
const sameName = (a, b) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());
const color = role => role === 'white' ? 'W' : 'B';
const types = new Set(['free', 'ranked', 'tournament', 'teaching', 'demonstration', 'review']);

function liveGame(data) {
  if (!Number.isSafeInteger(data?.channelId) || data.channelId <= 0 || data.private ||
      data.over || !types.has(data.gameType) || !Number.isInteger(data.size) || data.size < 2 || data.size > 25) return;
  return { id: data.channelId, title: data.name, type: data.gameType, size: data.size,
    black: player(data.players?.black, 'Black'), white: player(data.players?.white, 'White'),
    moves: data.moveNum ?? 0, observers: data.observers ?? 0 };
}

function point(loc, size) {
  if (loc === 'PASS') return null;
  if (!Number.isInteger(loc?.x) || !Number.isInteger(loc?.y) ||
      loc.x < 0 || loc.x >= size || loc.y < 0 || loc.y >= size) return undefined;
  return loc.y * size + loc.x;
}

function clock(current, now) {
  if (!Number.isFinite(current?.time)) return undefined;
  return { seconds: current.time, expiration: current.running && !current.paused ? now + current.time * 1000 : null,
    periods: current.periodsLeft, movesLeft: current.stonesLeft };
}

function result(score) {
  if (typeof score === 'number') return !score ? '0' : (score > 0 ? 'B+' : 'W+') + Math.abs(score);
  if (typeof score !== 'string') return '';
  return score.replace(/\+RESIGN$/i, '+R').replace(/\+TIME$/i, '+T').replace(/\+FORFEIT$/i, '+F')
    .replace(/^NO_RESULT$/i, 'Void').replace(/^(?:UNKNOWN|UNFINISHED)$/i, '?');
}

class KgsGame {
  constructor(message) {
    this.id = message.channelId;
    this.summary = message.gameSummary ?? {};
    this.nodes = new Map();
    this.state = {};
    this.clocks = {};
    this.chat = [];
    this.pending = false;
    this.revision = 0;
    this.update(message);
  }

  node(id) {
    if (!this.nodes.has(id)) this.nodes.set(id, { props: [] });
    return this.nodes.get(id);
  }

  apply(events) {
    for (const event of events ?? []) {
      const { type, nodeId } = event;
      if (!Number.isInteger(nodeId)) continue;
      if (this.active == null) this.active = nodeId;
      const node = this.node(nodeId);
      if (type === 'ACTIVATED') this.active = nodeId;
      else if (type === 'CHILD_ADDED' && Number.isInteger(event.childNodeId)) {
        this.node(event.childNodeId).parent = nodeId;
      } else if (type === 'PROP_ADDED' || type === 'PROP_GROUP_ADDED') {
        node.props.push(...(event.props ?? [event.prop]).filter(Boolean));
      } else if (['PROP_CHANGED', 'PROP_REMOVED', 'PROP_GROUP_REMOVED'].includes(type)) {
        for (const prop of (event.props ?? [event.prop]).filter(Boolean)) {
          const loc = JSON.stringify(prop.loc);
          node.props = node.props.filter(item => !(item.name === prop.name && item.color === prop.color &&
            JSON.stringify(item.loc) === loc));
          if (type === 'PROP_CHANGED') node.props.push(prop);
        }
      }
    }
  }

  update(message) {
    if (['GAME_JOIN', 'GAME_STATE', 'GAME_OVER'].includes(message.type)) {
      for (const key of ['actions', 'doneId', 'over', 'adjourned', 'blackDoneSent', 'whiteDoneSent', 'score']) {
        if (Object.hasOwn(message, key)) this.state[key] = message[key];
      }
      if (message.type === 'GAME_OVER') this.state.over = true;
      if (message.clocks) {
        const now = Date.now();
        this.clocks = { B: clock(message.clocks.black, now), W: clock(message.clocks.white, now) };
      }
    }
    if (message.type === 'GAME_UNDO_REQUEST') this.undo = message.role;
    if (message.type === 'CHAT' && message.text) {
      this.chat = [...this.chat, { name: message.user?.name ?? 'KGS', text: String(message.text).slice(0, 1000) }].slice(-60);
    }
    if (message.sgfEvents?.length) {
      this.apply(message.sgfEvents);
      this.pending = false;
      this.undo = null;
    }
    if (message.type === 'GAME_STATE' || message.type === 'GAME_OVER') this.pending = false;
    if (message.type !== 'CHAT') this.revision++;
  }

  action(name, username) {
    return this.state.actions?.some(item => item.action === name && sameName(item.user?.name, username)) ?? false;
  }

  snapshot(username, listing) {
    const line = [];
    const seen = new Set();
    for (let id = this.active; id != null && !seen.has(id); id = this.nodes.get(id)?.parent) {
      seen.add(id);
      const node = this.nodes.get(id);
      if (node) line.push(node);
    }
    line.reverse();
    const root = line[0]?.props ?? [];
    const rule = root.find(prop => prop.name === 'RULES') ?? {};
    const size = rule.size ?? this.summary.size ?? listing?.size ?? 19;
    const initial = { B: [], W: [] };
    const moves = [];
    const dead = new Set();
    let initialTurn = rule.handicap > 1 ? 'W' : 'B';
    let turn = initialTurn;
    let sgfResult;
    for (const node of line) {
      for (const prop of node.props) {
        const loc = point(prop.loc, size);
        if (prop.name === 'ADDSTONE' && !moves.length && loc != null) initial[color(prop.color)].push(loc);
        if (prop.name === 'SETWHOSEMOVE') {
          turn = color(prop.color);
          if (!moves.length) initialTurn = turn;
        }
        if (prop.name === 'MOVE' && loc !== undefined) {
          moves.push({ color: color(prop.color), point: loc });
          turn = prop.color === 'white' ? 'B' : 'W';
        }
        if (prop.name === 'DEAD' && loc != null) dead.add(loc);
        if (prop.name === 'RESULT') sgfResult = prop.text;
      }
    }
    const players = this.summary.players ?? {};
    const black = player(players.black ?? listing?.black, root.find(prop => prop.name === 'PLAYERNAME' && prop.color === 'black')?.text ?? 'Black');
    const white = player(players.white ?? listing?.white, root.find(prop => prop.name === 'PLAYERNAME' && prop.color === 'white')?.text ?? 'White');
    const ownColor = sameName(username, black.name) ? 'B' : sameName(username, white.name) ? 'W' : null;
    const canMove = ownColor === turn && this.action('MOVE', username);
    const canScore = this.action('SCORE', username);
    const isScoring = this.state.actions?.some(item => item.action === 'SCORE') ||
      (!this.state.over && Number.isInteger(this.state.doneId) && (this.state.blackDoneSent || this.state.whiteDoneSent));
    const outcome = result(this.state.score ?? this.summary.score ?? sgfResult);
    const phase = this.state.over || outcome && outcome !== '?' ? 'finished' :
      isScoring ? 'scoring' : 'playing';
    return { id: this.id, revision: this.revision, phase, width: size, height: size,
      title: root.find(prop => prop.name === 'GAMENAME')?.text ?? listing?.title, black, white, ownColor,
      initial, initialTurn, moves, turn,
      rules: (rule.rules ?? listing?.rules ?? 'japanese').replaceAll('_', '-'), komi: rule.komi ?? 6.5, handicap: rule.handicap,
      dead: [...dead], result: outcome, clocks: this.clocks, chat: this.chat, pending: this.pending,
      canMove, canScore, undo: this.undo, adjourned: Boolean(this.state.adjourned) };
  }
}

module.exports = { KgsGame, liveGame, player, sameName };
