import { moveOf } from './rules.mjs';

export const annotationFields = {
  BM: 'Bad move', TE: 'Tesuji / good move', DO: 'Doubtful move', IT: 'Interesting move',
  GB: 'Good for Black', GW: 'Good for White', DM: 'Even position', UC: 'Unclear position', HO: 'Hotspot',
};
export const moveAnnotations = ['BM', 'TE', 'DO', 'IT'];
export const positionAnnotations = ['GB', 'GW', 'DM', 'UC', 'HO'];
export const isFlagAnnotation = key => key === 'DO' || key === 'IT';

export function annotationChanges(node, moveChoice = '', positionChoice = '') {
  const changes = Object.fromEntries(Object.keys(annotationFields).map(key => [key, undefined]));
  const apply = (keys, choice) => {
    const [key, strength] = choice.split(':');
    if (keys.includes(key)) changes[key] = [isFlagAnnotation(key) ? '' : strength === '2' ? '2' : '1'];
  };
  if (node.props.B || node.props.W) apply(moveAnnotations, moveChoice);
  apply(positionAnnotations, positionChoice);
  return changes;
}
export const markupProperties = ['TR', 'SQ', 'CR', 'MA', 'LB', 'SL', 'DD', 'AR', 'LN', 'TB', 'TW'];
export const setupProperties = ['AB', 'AW', 'AE', 'PL'];

export function letter(index) {
  return (index >= 26 ? letter(Math.floor(index / 26) - 1) : '') + String.fromCharCode(65 + index % 26);
}

export function variationMarkers(game, style) {
  const siblings = style & 1;
  if (style & 2) return [];
  const nodes = siblings ? game.parent?.children ?? [] : game.node.children;
  const { width, height } = game.size;
  return nodes.flatMap((node, index) => {
    const move = moveOf(node, width, height);
    return move && move.point !== -1 && (!siblings || node !== game.node)
      ? [{ ...move, id: node.id, label: letter(index) }] : [];
  });
}

export function labelsAt(labels, location, style, custom) {
  const next = labels.filter(value => !value.startsWith(location + ':'));
  if (custom !== undefined) {
    if (custom) next.push(location + ':' + custom);
  } else if (next.length === labels.length) {
    const used = new Set(labels.map(value => value.slice(3)));
    const label = n => style === 'letters' ? letter(n - 1) : String(n);
    let index = 1;
    while (used.has(label(index))) index++;
    next.push(location + ':' + label(index));
  }
  return next;
}

export function clockDisplay({ seconds, overtime }) {
  if (seconds === undefined && overtime === undefined) return '';
  const value = Math.round(Number(seconds) * 1000) / 1000;
  let time = '';
  if (Number.isFinite(value) && value >= 0) {
    const minutes = Math.floor(value / 60);
    const rest = String(Math.round((value % 60) * 1000) / 1000);
    time = minutes + ':' + (value % 60 < 10 ? '0' : '') + rest;
  }
  return [time, overtime === undefined ? '' : overtime + ' OT'].filter(Boolean).join(' · ');
}
