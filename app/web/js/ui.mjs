export const $ = id => document.getElementById(id);

export function element(tag, attributes = {}, content) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attributes)) {
    if (value !== undefined) node.setAttribute(key, value);
  }
  if (content != null) node.textContent = content;
  return node;
}

export function field(label, name, options = {}) {
  const { value = '', choices, type = 'text', ...attributes } = options;
  const wrapper = element('label', { class: type === 'checkbox' ? 'field checkbox' : 'field' });
  const input = choices ? element('select', { name, ...attributes }) :
    type === 'textarea' ? element('textarea', { name, rows: 3, ...attributes }) :
      element('input', { name, type, ...attributes });
  if (choices) for (const [key, text] of choices) input.append(element('option', { value: key }, text));
  if (type === 'checkbox') input.checked = Boolean(value);
  else input.value = value;
  if (type === 'checkbox') wrapper.append(input, document.createTextNode(label));
  else wrapper.append(element('span', {}, label), input);
  return wrapper;
}

let applyDialog;
let dialogPreviousFocus;
export function dialog(title, fields, submit, callback) {
  const modal = $('dialog');
  if (modal.open) {
    modal.addEventListener('close', () => dialog(title, fields, submit, callback), { once: true });
    return;
  }
  dialogPreviousFocus = document.activeElement;
  $('dialog-title').textContent = title;
  $('dialog-fields').replaceChildren(...fields);
  $('dialog-submit').textContent = submit;
  applyDialog = callback;
  modal.showModal();
}
function restoreDialogFocus() {
  if ($('dialog').open) return;
  const opener = dialogPreviousFocus;
  applyDialog = null;
  dialogPreviousFocus = null;
  $('dialog-fields').replaceChildren();
  if (opener?.isConnected) opener.focus({ preventScroll: true });
}
$('dialog-form').addEventListener('submit', event => {
  event.preventDefault();
  const handler = event.submitter?.value === 'cancel' ? null : applyDialog;
  const values = Object.fromEntries(new FormData(event.currentTarget));
  $('dialog').close();
  restoreDialogFocus();
  try { Promise.resolve(handler?.(values)).catch(error => toast(error.message)); }
  catch (error) { toast(error.message); }
});
$('dialog').addEventListener('close', restoreDialogFocus);

let toastTimer;
export function toast(message) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 3600);
}

export function download(data, type, name) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const url = URL.createObjectURL(blob);
  const anchor = element('a', { href: url, download: name });
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
