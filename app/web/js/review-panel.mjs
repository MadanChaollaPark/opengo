import { $, element } from './ui.mjs';
import { colorName } from './rules.mjs';
import { reviewTime } from './review.mjs';
import { signed } from './graph.mjs';

let reviewKey = '';

export function renderReview(item, snapshot, { tabId, ready, previewId, focus, onJump, onPreview }) {
  const record = snapshot.record;
  const { covered, total, complete, stale, reviewing, branch, major } = snapshot;
  const key = JSON.stringify([tabId, item.current, ready, covered, total, complete, stale, reviewing,
    branch, record?.key, record?.completed, record?.total, record?.error, snapshot.paused, major, previewId, focus]);
  if (key === reviewKey) return;
  reviewKey = key;
  const progress = $('review-progress');
  const list = $('swing-list');
  const focused = document.activeElement?.dataset.reviewControl;
  if (reviewing) {
    const bar = element('progress', { max: record.total, value: record.completed, 'aria-label': 'Game review progress' });
    const state = snapshot.paused ? 'Waiting for KataGo · ' : 'Analyzing ';
    progress.replaceChildren(element('span', {}, state + record.completed + ' of ' + record.total + ' positions'),
      element('button', { 'data-action': 'review', 'data-review-control': 'cancel', class: 'cancel-review' }, 'Cancel'), bar);
    if (!snapshot.paused && record.completed >= 4 && record.elapsed > 0) {
      const remaining = record.elapsed * (record.total - record.completed) / record.completed;
      progress.append(element('small', {}, 'About ' + reviewTime(remaining) + ' left'));
    }
  } else if (complete) {
    progress.textContent = focus
      ? major.length ? 'Biggest win-rate drops for ' + (focus === 'B' ? 'Black' : 'White') : 'No win-rate drops for ' + (focus === 'B' ? 'Black' : 'White')
      : major.length ? 'Biggest win-rate swings' : 'Review complete. No moves to compare.';
  }
  else if (stale || covered) {
    const text = stale ? 'Review out of date' : 'Partially reviewed (' + covered + ' of ' + total + ' positions)';
    const action = stale ? 'review' : 'review-remaining';
    progress.replaceChildren(document.createTextNode(text + ' — '), element('button', {
      'data-action': action, 'data-review-control': action, disabled: ready ? undefined : '',
    }, stale ? 'Re-run review' : 'Review remaining'));
  } else progress.textContent = 'Not reviewed';
  if (!reviewing && complete && !record?.error && record?.elapsed) {
    const mode = record.speed === 'quick' ? 'Quick' : 'Standard';
    progress.append(element('small', { class: 'review-time' }, mode + ' review · ' + reviewTime(record.elapsed)));
  }
  if (!reviewing && record?.error && record.error !== 'Review stopped.') progress.append(element('p', {}, record.error));
  const caption = $('swing-caption');
  caption.hidden = branch === undefined || !major.length;
  list.replaceChildren(...major.map(swing => {
    const row = element('div', { class: 'swing', 'aria-current': swing.id === item.current ? 'true' : undefined });
    const details = element('div', { class: 'swing-move' });
    details.append(element('strong', {}, swing.number + ' · ' + colorName(swing.color) + ' ' + swing.played),
      element('small', {}, 'AI ' + (swing.best ?? '—')));
    const changes = element('div', { class: 'swing-changes', title: 'Win probability and score changes for the player who moved' });
    changes.append(element('b', { 'data-change': swing.change < 0 ? 'loss' : 'gain' }, signed(swing.change) + ' pp'));
    if (Number.isFinite(swing.scoreChange)) changes.append(element('b', { 'data-change': swing.scoreChange < 0 ? 'loss' : 'gain' }, signed(swing.scoreChange) + ' pts'));
    row.append(details, changes);
    const jump = element('button', { 'aria-label': 'Jump to move ' + swing.number, 'data-review-control': 'jump-' + swing.id }, 'Jump');
    jump.addEventListener('click', () => onJump(swing.id));
    const showing = previewId === swing.id;
    const show = element('button', { disabled: swing.best ? undefined : '', 'aria-pressed': String(showing), 'data-review-control': 'best-' + swing.id,
      title: swing.best ? 'AI recommends ' + swing.best : 'No recommendation available' }, showing ? 'Return to game' : 'Show AI best');
    show.addEventListener('click', () => onPreview(swing));
    row.append(jump, show);
    return row;
  }));
  if (focused) {
    const control = document.querySelector('[data-review-control="' + focused + '"]');
    (control ?? $('review')).focus({ preventScroll: true });
  }
}
