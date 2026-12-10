import { api } from './engine.mjs';
import { OnlineBoard } from './online-board.mjs';

export class OnlineSessionView {
  constructor(provider, section, openReview) {
    this.provider = provider;
    this.section = section;
    this.openReview = openReview;
    this.state = {};
    this.board = new OnlineBoard(this.role('board'), (action, data) => this.gameAction(action, data),
      error => this.error(error));
    section.addEventListener('click', event => {
      const button = event.target.closest('button[data-command]');
      if (button) this.command(button);
    });
    section.addEventListener('submit', event => this.submit(event));
    this.role('watch-move').addEventListener('input', event => {
      const value = Number(event.currentTarget.value);
      this.watchAt = value < this.state.game?.moves.length ? value : null;
      this.render();
    });
    this.role('watch-live').addEventListener('click', () => {
      this.watchAt = null;
      this.render();
    });
  }

  role(name) { return this.section.querySelector(`[data-role="${name}"]`); }
  form(name) { return this.section.querySelector(`[data-form="${name}"]`); }
  button(name) { return this.section.querySelector(`button[data-command="${name}"]`); }

  show(visible) {
    this.visible = visible;
    this.section.hidden = !visible;
    clearTimeout(this.timer);
    if (visible) {
      this.render();
      this.poll();
    }
  }

  async poll() {
    if (!this.visible || this.polling) return;
    this.polling = true;
    try {
      if (!this.working) {
        const request = this.request;
        const state = await api(this.provider);
        if (!this.working && request === this.request) {
          this.state = state;
          this.render();
        }
      }
    } catch (error) { this.error(error.message); }
    finally {
      this.polling = false;
      if (this.visible) this.timer = setTimeout(() => this.poll(), 650);
    }
  }

  error(message) {
    const output = this.role('error');
    output.hidden = !message;
    output.textContent = message;
  }

  renderBoard(game, interactive) {
    if (this.watchedGame !== game?.id) {
      this.watchedGame = game?.id;
      this.watchAt = null;
    }
    const count = game?.moves.length ?? 0;
    const reviewing = game && (!game.ownColor || game.phase === 'finished');
    this.role('watch').hidden = !reviewing || !count;
    const slider = this.role('watch-move');
    slider.max = count;
    if (!reviewing || this.watchAt >= count) this.watchAt = null;
    slider.value = this.watchAt ?? count;
    this.role('watch-live').disabled = this.watchAt == null;
    if (this.watchAt == null || !game) return this.board.view(game, interactive);

    const recorded = { ...game, revision: game.revision + ':move-' + this.watchAt,
      dead: [], moves: game.moves.slice(0, this.watchAt) };
    this.role('turn').textContent = 'Viewing move ' + this.watchAt + ' of ' + count;
    return this.board.view(recorded, false);
  }

  async send(action, body = {}) {
    if (this.working) return false;
    this.working = action;
    this.request = (this.request ?? 0) + 1;
    this.error('');
    this.render();
    try {
      this.state = await api(this.provider, { method: 'POST', body: { action, ...body } });
      return true;
    } catch (error) { this.error(error.message); return false; }
    finally {
      this.working = '';
      this.render();
    }
  }
}
