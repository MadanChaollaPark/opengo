'use strict';

const playerPattern = '[A-Za-z][A-Za-z0-9_]{0,19}';
const coordinatePattern = '[A-HJ-T](?:1[0-9]|[1-9])';
const playerName = new RegExp('^' + playerPattern + '$', 'i');
const coordinate = new RegExp('^' + coordinatePattern + '$', 'i');
const pair = new RegExp('^(' + playerPattern + ')[: ]*-[: ]*(' + playerPattern + ')$', 'i');

function samePlayer(a, b) {
  return Boolean(a && b && a.toLowerCase() === b.toLowerCase());
}

class TelnetLines {
  constructor(onLine, respond) {
    this.onLine = onLine;
    this.respond = respond;
    this.line = [];
    this.mode = 'text';
  }

  add(chunk) {
    for (const byte of chunk) {
      if (this.mode === 'option') {
        // The client implements neither local WILL nor remote DO options.
        if (this.option === 251 || this.option === 253) {
          this.respond(Buffer.from([255, this.option === 251 ? 254 : 252, byte]));
        }
        this.mode = 'text';
      } else if (this.mode === 'suboption' || this.mode === 'suboption-end') {
        this.mode = this.mode === 'suboption-end' && byte === 240 ? 'text' :
          byte === 255 ? 'suboption-end' : 'suboption';
      } else if (this.mode === 'iac') {
        this.mode = byte >= 251 && byte <= 254 ? 'option' : byte === 250 ? 'suboption' : 'text';
        this.option = byte;
        if (byte === 255) this.line.push(byte);
      } else if (byte === 255) {
        this.mode = 'iac';
      } else if (byte === 10) {
        this.emit();
      } else if (byte >= 32 || byte === 9) {
        this.line.push(byte);
        if (this.line.length > 16384) throw new Error('Pandanet sent a response line that was too long.');
      }
    }
    // Telnet login and password prompts arrive without a trailing newline.
    if (this.line.length < 800 && /^(?:Login:|Password:|#>|Enter Dead Groups:)\s*$/i.test(this.decode().trim())) this.emit();
  }

  decode() { return Buffer.from(this.line).toString('utf8'); }

  emit() {
    const line = this.decode().trim();
    this.line = [];
    if (line) this.onLine(line);
  }
}

function gameListRow(text) {
  const m = /^\[\s*(\d+)\]\s+(\S+)\s+\[\s*([^\]]*?)\s*\]\s+vs\.?\s+(\S+)\s+\[\s*([^\]]*?)\s*\]\s+\(\s*(\d+)\s+(\d+)\s+(\d+)\s+([+-]?\d+(?:\.\d+)?)\s+(\d+)\s+(\S+)\s*\)\s+\(\s*(\d+)\s*\)/i.exec(text);
  if (!m) return null;
  const [, id, white, whiteRank, black, blackRank, count, size, handicap, komi, overtime, rule, observers] = m;
  if (+size < 2 || +size > 19) return null;
  return { id: +id, white, whiteRank, black, blackRank, count: +count, size: +size,
    handicap: +handicap, komi: +komi, overtime: +overtime, rule, observers: +observers };
}

function playerListRow(text) {
  const m = /^(\S+)\s+.*?\s+(NR|BC|\d+[kdp][*?+]?|[-])\s+(\d+)\s*\/\s*(\d+)\s+([\d-]+)\s+([\d-]+)\s+\S+\s+([QXS!B*-]+)\s+\S+(?:\s+([TF])(?:\s+.*)?)?\s*$/i.exec(text);
  if (!m || !playerName.test(m[1])) return null;
  const [, name, rank, wins, losses, , playing, flags, modern] = m;
  return { name, rank, wins: +wins, losses: +losses, available: playing === '-' && !flags.includes('X'),
    looking: flags.includes('!'), ...(modern ? { modern: modern === 'T' } : {}) };
}

function roomListRow(text) {
  const match = /^ROOM\s+(\d+):\s*([^;]+);([^;]*);[^;]*;(\d+);/i.exec(text);
  if (!match || match[3].includes('X')) return null;
  return { id: +match[1], name: match[2].trim(), size: +match[4] };
}

// IGS sends a numbered prompt after unsolicited events too. Match the
// response to the command before taking a prompt as its terminator.
function commandReply(command, lines) {
  const has = (code, pattern) => lines.some(line => line.code === code && pattern.test(line.content));
  if (has(5, /./)) return true;
  if (command.startsWith('seek ')) {
    if (has(63, /^ERROR\b/)) return true;
    if (command === 'seek config_list') return has(63, /^CONFIG_LIST_END\b/);
    if (command === 'seek entry_list') return has(63, /^ENTRY_LIST_END\b/);
    if (command === 'seek entry_cancel' && !lines.length) return true; // already gone, verify via entry_list
    return has(63, command === 'seek entry_cancel' ? /^(?:ENTRY_CANCEL|OPPONENT_FOUND)\b/
      : /^(?:ENTRY|ENTRY_CANCEL|OPPONENT_FOUND)\b/);
  }
  if (!lines.length) return true;
  if (/^(?:join |stats )/.test(command)) return has(9, /./);
  if (/^(?:n?match |decline )/.test(command)) return has(9, /./) || has(36, /./) || has(24, /SYSTEM/i);
  if (command.startsWith('toggle ')) {
    const flag = command.split(' ')[1];
    return lines.some(({ code, content }) => code === 9 &&
      (content.toLowerCase().startsWith('set ' + flag + ' ') || /^Setting you /i.test(content)));
  }
  if (command === 'games' || command.startsWith('games ')) return has(7, /./) || has(9, /game/i);
  if (command === 'user' || command === 'userlist') return has(42, /./) || has(9, /user/i);
  if (command === 'room') return has(9, /^ROOM/);
  if (command.startsWith('moves ')) {
    const id = Number(command.slice(6));
    return lines.some(line => line.code === 15 && gameHeader(line.content)?.id === id);
  }
  return true;
}

function seekEntry(text) {
  const match = /^ENTRY_LIST\s+(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+\s+\d+\s+(9|13|19)\s+(\d+)\s+(\d+)\s+([01])\b/.exec(text);
  if (!match || !playerName.test(match[1])) return null;
  const [, name, main, overtime, stones, size, weaker, stronger, rated] = match;
  return { name, main: +main, overtime: +overtime, stones: +stones, size: +size,
    weaker: +weaker, stronger: +stronger, rated: rated === '1' };
}

function matchPreset(text) {
  const match = /^CONFIG_LIST\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\b/.exec(text);
  if (!match) return null;
  const [, id, main, overtime, stones] = match;
  return { id: +id, main: +main, overtime: +overtime, stones: +stones };
}

function gameHeader(text) {
  const m = /^Game\s+(\d+)\s+[^:]*:\s*(\S+)\s+\(\s*(\d+)\s+(-?\d+)\s+(-?\d+)\s*\)\s+vs\s+(\S+)\s+\(\s*(\d+)\s+(-?\d+)\s+(-?\d+)\s*\)/i.exec(text);
  if (!m) return null;
  const [, id, white, whiteCaptures, whiteTime, whiteStones, black, blackCaptures, blackTime, blackStones] = m;
  return { id: +id, white, black, clock: {
    W: { seconds: +whiteTime, stones: Math.max(0, +whiteStones), captures: +whiteCaptures },
    B: { seconds: +blackTime, stones: Math.max(0, +blackStones), captures: +blackCaptures },
  } };
}

function gameMove(text) {
  const m = /^(\d+)\s*\(([BW])\)\s*:\s*(\S+)(?:\s+(\d+))?/i.exec(text);
  if (!m) return null;
  const [, index, color, value, handicap] = m;
  if (value.toLowerCase() === 'handicap' && +handicap >= 2 && +handicap <= 9) {
    return { index: +index, color: 'B', handicap: +handicap };
  }
  if (value.toLowerCase() === 'pass' || coordinate.test(value)) {
    return { index: +index, color: color.toUpperCase(), value: value.toLowerCase() === 'pass' ? 'pass' : value.toUpperCase() };
  }
  return null;
}

function pairTeams(line) {
  const match = /^B\s+W\s+B\s+W(?:\.{3})?\s*:\s*(.*?)\s*$/i.exec(line);
  const names = match?.[1].split(/[\s,]+/).map(name => name.replace(/\*$/, ''));
  if (names?.length !== 4 || names.some(name => !playerName.test(name)) ||
      new Set(names.map(name => name.toLowerCase())).size !== 4) return null;
  return { B: [names[0], names[2]], W: [names[1], names[3]] };
}

function nextPairPlayer(game) {
  if (!game.teams) return null;
  const color = game.moves.at(-1)?.color === 'B' ? 'W' : 'B';
  return game.teams[color][Math.floor(game.moves.length / 2) % 2];
}

function matchOffer(text) {
  const m = /(?:<|['"])((?:n?match|automatch)\s+[^<>'"]+)(?:>|['"])/i.exec(text);
  if (!m) return null;
  const command = m[1].trim().replace(/\s+/g, ' ');
  const [kind, name, color, ...settings] = command.split(' ');
  if (!playerName.test(name)) return null;
  if (kind.toLowerCase() === 'automatch' && !color) return { name, command, kind, details: 'Automatic match' };
  const modern = kind.toLowerCase() === 'nmatch';
  if (!(modern ? /^[BWN]$/i : /^[BW]$/i).test(color) || settings.length !== (modern ? 8 : 3) ||
      settings.some(value => !/^-?\d{1,5}(?:\.\d)?$/.test(value))) return null;
  const [size, main, overtime] = modern ? settings.slice(1, 4) : settings;
  const details = modern ? `${size}×${size} · ${main}s main · ${overtime}s overtime · ${settings[0]} handicap` :
    `${size}×${size} · ${main} min main · ${overtime} min overtime`;
  return { name, command, kind, color: color.toUpperCase(), details };
}

function gameEnding(text) {
  const m = /^\{Game\s+(\d+)\s*:\s*(\S+)\s+vs\s+([^\s:}]+)\s*:?\s*(.*?)\s*\}$/i.exec(text);
  if (!m) return null;
  const [, id, white, black, reason] = m;
  if (/adjourn/i.test(reason)) return { id: +id, white, black, adjourned: true };
  const scores = /\bW\s*([+-]?\d+(?:\.\d+)?)\s*[,;]?\s*B\s*([+-]?\d+(?:\.\d+)?)/i.exec(reason);
  const loser = /\b(Black|White)\b.*\b(resign\w*|time|forfeit\w*)\b/i.exec(reason);
  const sgf = /\b([BW]\+(?:\d+(?:\.\d+)?|[RTF]))\b/i.exec(reason);
  let result = sgf?.[1].toUpperCase();
  if (scores) {
    const diff = +scores[2] - +scores[1];
    result = diff ? (diff > 0 ? 'B+' : 'W+') + Math.abs(diff) : '0';
  } else if (loser) {
    result = (loser[1].toLowerCase() === 'black' ? 'W+' : 'B+') +
      (/resign/i.test(loser[2]) ? 'R' : /time/i.test(loser[2]) ? 'T' : 'F');
  } else if (/\b(?:jigo|draw)\b/i.test(reason)) {
    result = '0';
  }
  return result ? { id: +id, white, black, result } : null;
}

module.exports = { TelnetLines, commandReply, playerName, coordinate, pair, samePlayer, gameListRow,
  playerListRow, roomListRow, seekEntry, matchPreset, gameHeader, gameMove, matchOffer, gameEnding, pairTeams, nextPairPlayer };
