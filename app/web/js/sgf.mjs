const textProperties = new Set(['C', 'GC']);
const simpleProperties = new Set('AN AP BR BT CA CP DT EV GN N ON OT PB PC PW RE RO RU SO US WR WT LB FG'.split(' '));
const composedProperties = new Set('AP AR FG LB LN SZ'.split(' '));
let nextId = 1;

export function makeNode(props = {}, children = []) {
  return { id: nextId++, props, children };
}

export function reserveNodeIds(games) {
  const stack = [...games];
  while (stack.length) {
    const node = stack.pop();
    nextId = Math.max(nextId, node.id + 1);
    for (const child of node.children) stack.push(child);
  }
}

export function copyBranch(node, renewIds = true) {
  const copy = source => ({
    id: renewIds ? nextId++ : source.id,
    props: structuredClone(source.props),
    ...(source.raw ? { raw: structuredClone(source.raw) } : {}),
    children: [],
  });
  const root = copy(node);
  const stack = [[node, root]];
  while (stack.length) {
    const [source, target] = stack.pop();
    for (const child of source.children) {
      const copied = copy(child);
      target.children.push(copied);
      stack.push([child, copied]);
    }
  }
  return root;
}

export function parseSgf(input, { foxLineBreaks = false } = {}) {
  const source = input.replace(/^\uFEFF/, '');
  const games = [];
  const frames = [];
  let i = 0;
  const fail = message => { throw new SyntaxError(message + ' at character ' + (i + 1)); };
  // Some Fox archive records encode line endings twice. Treat them as
  // whitespace only between SGF tokens, preserving escapes inside values.
  function whitespace() {
    while (i < source.length) {
      if (/\s/.test(source[i])) i++;
      else if (foxLineBreaks && source.startsWith('\\r\\n', i)) i += 4;
      else if (foxLineBreaks && source.startsWith('\\n', i)) i += 2;
      else break;
    }
  }

  function readValue(property) {
    const start = ++i;
    let value = '';
    while (i < source.length) {
      const character = source[i++];
      if (character === ']') return { value, raw: source.slice(start, i - 1) };
      let data = character;
      if (character === '\\') {
        data = source[i++];
        if (data === undefined) break;
      }
      if (data === '\r' || data === '\n') {
        if (source[i] === (data === '\r' ? '\n' : '\r')) i++;
        if (character === '\\') continue;
        data = '\n';
      }
      if (simpleProperties.has(property) && /\s/.test(data)) data = ' ';
      if (textProperties.has(property) && data !== '\n' && /\s/.test(data)) data = ' ';
      value += data;
    }
    fail('Unclosed SGF property value');
  }

  whitespace();
  while (i < source.length) {
    const frame = frames.at(-1);
    switch (source[i]) {
      case '(':
        if (frame && !frame.tail) fail('Expected a parent node before the variation');
        if (frame) frame.branched = true;
        frames.push({ parent: frame?.tail });
        i++;
        break;
      case ')':
        if (!frame?.tail) fail('Expected a node before the end of the game tree');
        frames.pop();
        i++;
        break;
      case ';': {
        if (!frame || frame.branched) fail('Unexpected SGF node');
        const node = makeNode(Object.create(null));
        const parent = frame.tail ?? frame.parent;
        if (parent) parent.children.push(node);
        else games.push(node);
        frame.tail = node;
        i++;
        whitespace();
        while (/[A-Za-z]/.test(source[i] ?? '')) {
          const start = i;
          while (/[A-Za-z]/.test(source[i] ?? '')) i++;
          const name = source.slice(start, i);
          whitespace();
          if (source[i] !== '[') fail('Expected a value for ' + name);
          node.raw ??= Object.create(null);
          node.props[name] ??= [];
          node.raw[name] ??= [];
          while (source[i] === '[') {
            const entry = readValue(name);
            node.props[name].push(entry.value);
            node.raw[name].push(entry);
            whitespace();
          }
        }
        break;
      }
      default: fail('Expected an SGF game tree');
    }
    whitespace();
  }
  if (frames.length) fail('Unclosed SGF game tree');
  if (!games.length) fail('No SGF games found');
  return games;
}

function escapeValue(value, escapeColon = false) {
  const escaped = String(value).replaceAll('\\', '\\\\').replaceAll(']', '\\]');
  return escapeColon ? escaped.replaceAll(':', '\\:') : escaped;
}

function writeValue(property, value) {
  const colon = value.indexOf(':');
  if (colon >= 0 && composedProperties.has(property)) {
    return escapeValue(value.slice(0, colon), true) + ':' + escapeValue(value.slice(colon + 1), true);
  }
  return escapeValue(value);
}

export function serializeSgf(games, { utf8 = false } = {}) {
  const output = [];
  for (const root of games) {
    const stack = [{ node: root, open: true }];
    while (stack.length) {
      const entry = stack.pop();
      if (!entry.node) {
        output.push(')');
        continue;
      }
      if (entry.open) {
        output.push('(');
        stack.push({});
      }
      let node = entry.node;
      while (node) {
        output.push(';');
        const withCharset = utf8 && node === root;
        const props = withCharset ? { ...node.props, CA: ['UTF-8'] } : node.props;
        for (const [property, values] of Object.entries(props)) {
          if (!values.length) continue;
          output.push(property);
          for (const [index, value] of values.entries()) {
            const saved = withCharset && property === 'CA' ? undefined : node.raw?.[property]?.[index];
            output.push('[', saved?.value === value ? saved.raw : writeValue(property, value), ']');
          }
        }
        if (node.children.length === 1) {
          node = node.children[0];
        } else {
          for (let i = node.children.length - 1; i >= 0; i--) stack.push({ node: node.children[i], open: true });
          node = null;
        }
      }
    }
    output.push('\n');
  }
  return output.join('');
}

function decodeGame(bytes, start, label) {
  // Consume decoded characters so a Shift_JIS trail byte cannot look like an SGF escape.
  const decoder = label === 'iso-8859-1' ? null : new TextDecoder(label);
  let depth = 0;
  let inValue = false;
  let escaped = false;
  const chunks = [];
  for (let i = start; i < bytes.length; i++) {
    const byte = bytes[i];
    const ascii = byte < 128;
    const chunk = decoder ? decoder.decode(bytes.subarray(i, i + 1), { stream: true }) : String.fromCharCode(byte);
    chunks.push(chunk);
    if (!chunk) continue;
    // A decoder can emit a replacement character followed by an ASCII delimiter.
    const character = ascii ? chunk.at(-1) : chunk;
    if (inValue) {
      if (escaped) escaped = false;
      else if (character === '\\') escaped = true;
      else if (character === ']') inValue = false;
    } else if (character === '[') {
      inValue = true;
    } else if (character === '(') {
      depth++;
    } else if (character === ')' && --depth === 0) {
      return { source: chunks.join(''), end: i + 1 };
    }
  }
  return { source: chunks.join('') + (decoder?.decode() ?? ''), end: bytes.length };
}

function charsetLabel(name) {
  const key = name.trim().toLowerCase().replaceAll('_', '-');
  if (['utf8', 'utf-8'].includes(key)) return 'utf-8';
  if (['iso8859-1', 'iso-8859-1', 'latin1', 'latin-1'].includes(key)) return 'iso-8859-1';
  if (['gb2312', 'gb-2312', 'gb-2312-80', 'gbk'].includes(key)) return 'gbk';
  if (['euc-kr', 'euckr', 'ks-c-5601-1987'].includes(key)) return 'euc-kr';
  if (['sjis', 'shift-jis', 'shiftjis', 'cp932', 'windows-31j'].includes(key)) return 'shift_jis';
  return key;
}

function declaredCharset(source) {
  const prefix = /^\(\s*;/.exec(source);
  if (!prefix) return undefined;
  const property = /\s*([A-Za-z]+)\s*((?:\[(?:\\[\s\S]|[^\]\\])*\]\s*)+)/y;
  property.lastIndex = prefix[0].length;
  for (let match; (match = property.exec(source));) {
    if (match[1] === 'CA') return /^\[([^\]]+)\]/.exec(match[2])?.[1];
  }
}

export function parseSgfBytes(input, { fallbackEncoding = '' } = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const approximate = new TextDecoder('windows-1252').decode(bytes);
  const games = [];
  let start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  while (start < bytes.length) {
    while (/\s/.test(approximate[start] ?? '')) start++;
    if (start === bytes.length) break;
    if (bytes[start] !== 40) throw new SyntaxError('Expected an SGF game tree');
    const provisional = decodeGame(bytes, start, 'iso-8859-1');
    let advertised = declaredCharset(provisional.source);
    let decoded;
    if (!advertised) {
      try {
        decoded = { end: provisional.end, source: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(start, provisional.end)) };
      } catch {
        // In Shift_JIS and GBK a trail byte may resemble a closing bracket or backslash.
        for (const label of ['shift_jis', 'gbk', 'euc-kr']) {
          const candidate = decodeGame(bytes, start, label);
          advertised = declaredCharset(candidate.source);
          if (advertised && charsetLabel(advertised) === label) {
            decoded = candidate;
            break;
          }
          advertised = undefined;
        }
        if (!decoded && fallbackEncoding) advertised = fallbackEncoding;
        else decoded ??= provisional;
      }
    }
    try {
      if (!decoded) {
        const label = charsetLabel(advertised);
        if (label === 'utf-8') {
          try {
            decoded = { end: provisional.end, source: new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(start, provisional.end)) };
          } catch {
            throw new Error('SGF declares UTF-8 but contains invalid UTF-8 bytes.');
          }
        }
        else decoded = label === 'iso-8859-1' ? provisional : decodeGame(bytes, start, label);
      }
    }
    catch (error) {
      if (error instanceof RangeError) throw new Error('Unsupported SGF character encoding: ' + advertised);
      throw error;
    }
    games.push(...parseSgf(decoded.source));
    start = decoded.end;
  }
  if (!games.length) throw new SyntaxError('No SGF games found');
  return games;
}


const resultPattern = /^(?:0|Draw|Void|\?|[BW]\+(?:R|T|F|\d+(?:\.\d+)?))$/;

export function resultWarning(value) {
  if (value === undefined || value === '' || resultPattern.test(value)) return '';
  const suggestion = value.trim().replace(/^Black(?=\+)/i, 'B').replace(/^White(?=\+)/i, 'W')
    .replace(/^([bw])\+/i, (_, color) => color.toUpperCase() + '+')
    .replace(/\+(resign(?:ation)?|time|forfeit|[rtf])$/i, (_, reason) => '+' + reason[0].toUpperCase());
  const example = suggestion !== value && resultPattern.test(suggestion)
    ? suggestion : 'B+R, W+0.5, 0, Draw, Void, or ?';
  return 'Invalid SGF result “' + value + '”. Use ' + example + '.';
}

export function gameResultWarning(roots) {
  const stack = [...roots].reverse();
  while (stack.length) {
    const node = stack.pop();
    const warning = resultWarning(node.props.RE?.[0]);
    if (warning) return warning;
    for (let index = node.children.length - 1; index >= 0; index--) stack.push(node.children[index]);
  }
  return '';
}
