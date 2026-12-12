import { api } from './engine.mjs';
import { element } from './ui.mjs';
import { setupDragon } from './dragon.mjs';
import { setupTygem, setupRecords } from './tygem-view.mjs';
import { additionalServers, foxSgf, questSgf, recordId } from './shared-games.mjs';

export { additionalServers };

export function setupProviders(options) {
  const providers = new Map();
  for (const site of additionalServers) {
    const root = document.getElementById(site);
    let refresh;
    if (site === 'dragon') refresh = setupDragon(root, options.review);
    else if (site === 'tygem') refresh = setupTygem(root, options);
    else {
      const panel = document.getElementById('tygem-drop').cloneNode(true);
      for (const node of [panel, ...panel.querySelectorAll('[id]')]) node.id = node.id.replace('tygem-', site + '-');
      panel.setAttribute('aria-labelledby', site + '-import');
      const ngf = site === 'wbaduk';
      panel.querySelector('p').textContent = ngf ? 'Drop WBaduk NGF or SGF files here.' : 'Choose a saved SGF file or load a shared game.';
      panel.querySelector('input').accept = (ngf ? '.ngf,' : '') + '.sgf,application/x-go-sgf';
      root.querySelector('.server-layout').append(panel);
      const choose = setupRecords(root, options);
      if (!ngf) bindSharedRecords(root, site, choose);
    }
    providers.set(site, { root, refresh });
  }
  return selected => {
    for (const [site, { root, refresh }] of providers) {
      root.hidden = site !== selected;
      if (!root.hidden) refresh?.();
    }
  };
}

function bindSharedRecords(root, site, choose) {
  const form = root.querySelector('[data-record]');
  const input = form.querySelector('input,textarea');
  const status = root.querySelector('[data-feedback]');
  let sequence = 0;
  async function open(value) {
    const key = ++sequence;
    status.textContent = 'Loading game…';
    try {
      let text, name;
      if (value.trim().startsWith('(')) {
        text = value;
        name = site;
      } else {
        const id = recordId(site, value);
        name = site + '-' + id;
        const data = await api('record?' + new URLSearchParams({ site, id }));
        if (key !== sequence) return;
        text = site === 'fox' ? foxSgf(data.sgf) : questSgf(data, root.querySelector('#quest-komi').value);
      }
      status.textContent = '';
      choose([new File([text], name + '.sgf', { type: 'application/x-go-sgf' })]);
    } catch (error) {
      if (key === sequence) status.textContent = error.message;
    }
  }
  form.onsubmit = event => { event.preventDefault(); open(input.value); };
  if (site !== 'fox') return;
  const browse = root.querySelector('#fox-latest');
  const list = root.querySelector('#fox-recent');
  browse.onclick = async () => {
    browse.disabled = true;
    status.textContent = 'Getting recent records…';
    try {
      const { games } = await api('fox');
      list.replaceChildren();
      for (const game of games) {
        const button = element('button', { type: 'button' }, game.title);
        button.onclick = () => { input.value = game.id; open(game.id); };
        list.append(button);
      }
      status.textContent = 'Choose a game to preview it.';
    } catch (error) { status.textContent = error.message; }
    finally { browse.disabled = false; }
  };
}
