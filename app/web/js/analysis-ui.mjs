import { api, EngineConnection } from './engine.mjs';
import { reviewBudget, analysisSegments, reviewSwings, biggestSwings, analysisConfig, komiNotice, readReview, writeReviewRuns } from './review.mjs';
import { positionSignature } from './game.mjs';
import { graphPositions } from './graph.mjs';
import { toast } from './ui.mjs';

function sameConfig(a, b) {
  return a?.rules === b.rules && a.komi === b.komi;
}

export class Analysis {
  constructor(currentGame, options, redraw, onReviewSaved, onCheckpoint) {
    this.onCheckpoint = onCheckpoint;
    this.currentGame = currentGame;
    this.options = options;
    this.redraw = redraw;
    this.onReviewSaved = onReviewSaved;
    this.jobs = new Map();
    this.liveResults = new WeakMap();
    this.signatures = new WeakMap();
    this.reviews = new WeakMap();
    this.imported = new WeakMap();
    this.savedReviews = new WeakMap();
    this.validated = new WeakMap();
    this.activeReviews = new Map();
    this.reviewLines = new WeakMap();
    this.live = false;
    this.online = false;
    this.serial = 0;
    this.prefix = 'goban-' + Math.random().toString(36).slice(2);
    this.defaults = {};
    this.connection = new EngineConnection({
      status: status => {
        this.status = status;
        if (status && !this.loadedSettings) {
          this.loadedSettings = true;
          api('settings').then(defaults => {
            if (defaults && typeof defaults === 'object') {
              this.defaults = defaults;
              this.sync();
              redraw();
            }
          }).catch(() => { this.loadedSettings = false; });
        }
        this.resumeReviews();
        this.sync();
        redraw();
      },
      connection: online => {
        this.online = online;
        if (!online) for (const [id, job] of this.jobs) {
          this.clearWatchdog(job);
          if (job.estimate) this.fail(id, 'KataGo disconnected.');
        }
        if (online) {
          for (const job of this.jobs.values()) if (job.review) job.retryAt = Date.now();
          this.resumeReviews();
        }
        this.sync();
        redraw();
      },
      analysis: result => this.receive(result),
      analysisError: result => {
        const job = this.jobs.get(result.id);
        if (job?.review && !this.ready) {
          this.clearWatchdog(job);
          job.retryAt = Date.now();
        }
        else this.fail(result.id, result.message);
      },
    });
  }

  get ready() { return this.online && this.status?.engine === 'ready'; }
  get canReview() { return this.ready || (this.online && this.status?.engine === 'starting'); }

  track(game) {
    if (this.imported.has(game)) return;
    const { results, tip, runs } = readReview(game);
    const records = runs.map(run => ({
      ...run, ids: game.path(run.tip).map(node => node.id),
      completed: run.results.size, total: run.results.size,
    }));
    if (results.size) {
      const line = tip === undefined ? game.line() : game.path(tip);
      const config = analysisConfig(game, {}, line);
      const entries = new Map();
      const ids = new Set(line.map(node => node.id));
      for (const [id, result] of results) {
        if (ids.has(this.nodeId(id))) entries.set(id, { signature: this.signature(game, id, config), result });
      }
      records.unshift({
        key: 'legacy-' + this.signature(game, line.at(-1).id, config), config, ids: [...ids], results: entries,
        completed: entries.size, total: entries.size,
      });
    }
    this.imported.set(game, records);
  }

  nodeId(id) { return typeof id === 'string' ? Number(id.slice(7)) : id; }

  reviewVersion(game) { return this.savedReviews.get(game) ?? 0; }

  validResults(game, review, selectedConfig) {
    const context = selectedConfig && selectedConfig.rules + '|' + selectedConfig.komi;
    const cached = this.validated?.get(review);
    if (cached?.revision === game.revision && cached.defaults === this.defaults && cached.completed === review.completed &&
      cached.context === context) return cached.entries;
    const entries = new Map();
    const line = review.ids?.length ? this.reviewLine(game, review) : game.line();
    const config = selectedConfig ?? analysisConfig(game, this.defaults, line);
    if (!review.config || sameConfig(review.config, config)) {
      const reviewed = new Set(line.map(node => node.id));
      for (const [id, entry] of review.results) {
        if (reviewed.has(this.nodeId(id)) && entry.signature === this.signature(game, id, config)) entries.set(id, entry.result);
      }
    }
    this.validated?.set(review, { revision: game.revision, defaults: this.defaults, completed: review.completed, context, entries });
    return entries;
  }

  savedRuns(game) {
    const records = [...this.imported?.get(game) ?? []];
    for (const review of this.reviews.get(game)?.values() ?? []) {
      if (!review.error && review.completed === review.total) records.push(review);
      else if (review.previous && review.previous.completed === review.previous.total && !review.previous.error) records.push(review.previous);
      else if (review.checkpoint) records.push(review.checkpoint);
      else if (review.previous?.checkpoint) records.push(review.previous.checkpoint);
    }
    return records;
  }

  reviewedResults(game) {
    const results = new Map();
    for (const review of this.savedRuns(game)) {
      for (const [id, result] of this.validResults(game, review)) results.set(id, result);
    }
    // Optional SGF comments have room for one evaluation per node.
    // On a shared prefix prefer the selected line's review.
    for (const [id, result] of this.snapshot(game, game.line()).reviewResults) results.set(id, result);
    return results;
  }

  reviewRoot(game) {
    this.track(game);
    const completed = this.savedRuns(game);
    if (!completed.length && !this.imported.get(game).length) return game.root;
    const unique = new Map();
    for (const review of completed) {
      const line = this.reviewLine(game, review);
      if (line.length !== review.ids.length) continue;
      const tip = line.at(-1).id;
      unique.set(tip + '|' + this.signature(game, tip, review.config) + '|' +
        review.results.get(tip)?.signature, review);
    }
    return writeReviewRuns(game.root, unique.values());
  }

  signature(game, id, config = analysisConfig(game, this.defaults)) {
    const node = game.nodes.get(this.nodeId(id));
    if (!node) return '';
    let revision = this.signatures.get(game);
    if (revision?.number !== game.revision) {
      revision = { number: game.revision, configs: new Map() };
      this.signatures.set(game, revision);
    }
    const key = config.rules + '|' + config.komi;
    if (!revision.configs.has(key)) revision.configs.set(key, new Map());
    const values = revision.configs.get(key);
    if (!values.has(id)) values.set(id, positionSignature(game, node, config, typeof id === 'string'));
    return values.get(id);
  }

  results(game, { all = false } = {}) {
    const cached = this.liveResults.get(game);
    const results = new Map();
    if (!cached && !all) return results;
    const config = analysisConfig(game, this.defaults);
    for (const [id, entries] of cached ?? []) {
      let result = entries.get(this.signature(game, id, config))?.result;
      if (all && (!result || result.isDuringSearch)) {
        for (const [signature, entry] of entries) {
          if (entry.result.isDuringSearch || signature !== this.signature(game, id, entry.config)) continue;
          const nodeId = this.nodeId(id);
          const activeConfig = analysisConfig(game, this.defaults, game.line(nodeId));
          if (activeConfig.rules !== entry.config.rules || activeConfig.komi !== entry.config.komi) continue;
          result = entry.result;
          break;
        }
      }
      if (result) results.set(id, result);
    }
    if (all) {
      for (const [id, result] of this.reviewedResults(game)) results.set(id, result);
    }
    return results;
  }

  snapshot(game, line) {
    const config = analysisConfig(game, this.defaults, line);
    const records = this.reviews.get(game);
    const exact = records?.get(this.lineKey(game, line, config));
    const running = this.activeReviews.get(game);
    const { points } = graphPositions(line, game.size);
    const reviewResults = new Map();
    const matches = [];
    const runs = [...this.imported.get(game) ?? []];
    for (const review of records?.values() ?? []) {
      if (review.previous) runs.push(review.previous);
      runs.push(review);
    }
    let stale = false;
    for (const review of runs.reverse()) {
      let prefix = 0;
      while (prefix < line.length && line[prefix].id === review.ids[prefix]) prefix++;
      if (!prefix || !review.results.size) continue;
      // Keep the original path for fork detection, even after its branch was deleted.
      const fork = prefix < Math.min(line.length, review.ids.length);
      const entries = this.validResults(game, review, config);
      if (!fork && points.some(({ id }) => review.results.has(id) && !entries.has(id))) stale = true;
      if (entries.size) matches.push({ entries, prefix, fork });
    }
    matches.sort((a, b) => Number(a.fork) - Number(b.fork) || b.prefix - a.prefix);
    let branch;
    for (const { entries, prefix, fork } of matches) {
      for (let index = 0; index < prefix; index++) {
        const id = line[index].id;
        if (!reviewResults.has(id) && entries.has(id)) {
          reviewResults.set(id, entries.get(id));
          if (fork) branch ??= line[prefix - 1].id;
        }
        const before = 'before-' + id;
        if (!reviewResults.has(before) && entries.has(before)) reviewResults.set(before, entries.get(before));
      }
    }
    const covered = points.filter(({ id }) => reviewResults.has(id)).length;
    const total = points.length;
    const complete = covered === total;
    if (complete) branch = undefined;
    const results = reviewResults.size && !this.live ? reviewResults : new Map([...this.results(game), ...reviewResults]);
    const { width, height } = game.size;
    const items = reviewResults.size ? reviewSwings(line, reviewResults, width, height) : [];
    return {
      line, branch, results, reviewResults, covered, total, complete,
      record: running ?? exact, stale: stale && !complete,
      paused: Boolean(running && !this.ready),
      reviewing: Boolean(running && !running.error && running.completed < running.total),
      swings: new Map(items.map(item => [item.id, item])),
      major: biggestSwings(items),
    };
  }

  reviewLine(game, review) {
    const cached = this.reviewLines?.get(review);
    if (cached?.revision === game.revision) return cached.nodes;
    const nodes = [];
    for (const id of review.ids ?? []) {
      const node = game.nodes.get(id);
      if (!node || (nodes.length && game.parents.get(id) !== nodes.at(-1))) break;
      nodes.push(node);
    }
    this.reviewLines?.set(review, { revision: game.revision, nodes });
    return nodes;
  }

  lineKey(game, line, config = analysisConfig(game, this.defaults, line)) {
    const tip = line.at(-1).id;
    return tip + '|' + this.signature(game, tip, config);
  }

  request(game, segment, targets, review, segmentNumber, estimate) {
    const id = this.prefix + '-' + ++this.serial;
    const pending = new Set(targets.keys());
    const { config } = segment;
    const signatures = new Map([...targets.values()].flat().map(key => [key, this.signature(game, key, config)]));
    const body = {
      id, ...segment.body, maxVisits: review?.visits ?? (this.options().visits || this.defaults.maxVisits || 125),
      includeOwnership: !review, priority: review ? 0 : 10,
    };
    if (estimate) {
      body.maxVisits = Math.min(50, Number(body.maxVisits));
      body.priority = 20;
    } else if (!review) body.reportDuringSearchEvery = .3;
    const job = { game, targets, signatures, pending, review, config, segmentNumber, body, estimate };
    this.jobs.set(id, job);
    if (review && !this.ready) {
      // Keep the selected line and depth while the bundled engine tunes.
      job.waitingForStartup = true;
      job.retryAt = 0;
    } else this.submit(id, job);
    return id;
  }

  resumeReviews() {
    for (const [id, job] of this.jobs) {
      if (job.waitingForStartup && ['error', 'missing'].includes(this.status?.engine)) {
        this.fail(id, 'KataGo could not start.');
        continue;
      }
      if (!this.ready || !(job.retryAt <= Date.now())) continue;
      if (job.waitingForStartup) {
        job.waitingForStartup = false;
        job.review.started = performance.now();
      }
      this.submit(id, job);
    }
  }

  submit(id, job) {
    job.retryAt = undefined;
    this.clearWatchdog(job);
    const submission = job.submission = (job.submission ?? 0) + 1;
    const body = { ...job.body, analyzeTurns: [...job.pending] };
    api('analyze', { method: 'POST', body, signal: AbortSignal.timeout(10000) }).then(result => {
      if (job.cancelled) { this.terminate(id); return; }
      if (job.submission !== submission) return;
      if (!result?.ok) this.fail(id, 'KataGo did not accept the analysis request.');
      else if (this.ready && this.jobs.get(id) === job) this.watchTurn(id, job);
    }).catch(error => {
      if (this.jobs.get(id) !== job || job.submission !== submission) return;
      if (!job.estimate && (error.status === 503 || error instanceof TypeError || error.name === 'TimeoutError')) {
        if (job.review) job.retryAt = Date.now() + 1000;
        else this.cancelLive();
        this.connection.refresh();
      } else {
        this.fail(id, error.message);
      }
    });
  }

  clearWatchdog(job) {
    clearTimeout(job.watchdog);
    job.watchdog = undefined;
    job.watchedTurn = undefined;
  }

  watchTurn(id, job) {
    const turn = job.pending.values().next().value;
    if (job.watchdog && job.watchedTurn === turn && this.ready) return;
    this.clearWatchdog(job);
    if (!this.ready || turn === undefined) return;
    // Allow queued turns to finish in any order. A missing earlier reply
    // keeps its deadline even if later turns or partial results arrive.
    job.watchedTurn = turn;
    const timeout = Math.max(120, (this.defaults?.maxTime || 0) * 2 + 15) * 1000;
    job.watchdog = setTimeout(() => {
      this.fail(id, 'No final KataGo result arrived for turn ' + turn + ' before the timeout.');
    }, timeout);
    job.watchdog.unref?.();
  }

  terminate(id) { api('terminate', { method: 'POST', body: { id } }).catch(() => {}); }

  cancel(id) {
    const job = this.jobs.get(id);
    if (!job) return;
    job.cancelled = true;
    this.clearWatchdog(job);
    this.jobs.delete(id);
    if (!job.waitingForStartup) this.terminate(id);
  }

  receive(result) {
    const job = this.jobs.get(result.id);
    if (!job || job.cancelled || !job.pending.has(result.turnNumber)) return;
    const { game, review, config, estimate } = job;
    if (estimate) {
      if (!result.isDuringSearch) {
        this.clearWatchdog(job);
        this.jobs.delete(result.id);
        estimate(result);
      }
      return;
    }
    if (!review && !this.liveResults.has(game)) this.liveResults.set(game, new Map());
    const cache = review ? undefined : this.liveResults.get(game);
    for (const id of job.targets.get(result.turnNumber)) {
      const signature = job.signatures.get(id);
      if (!signature || signature !== this.signature(game, id, config)) continue;
      if (review) {
        if (!result.isDuringSearch) review.results.set(id, { signature, result });
        continue;
      }
      if (!cache.has(id)) cache.set(id, new Map());
      const entries = cache.get(id);
      const previous = entries.get(signature);
      if (!result.isDuringSearch || !previous || previous.result.isDuringSearch) entries.set(signature, { config, result });
    }
    if (!result.isDuringSearch) {
      job.pending.delete(result.turnNumber);
      this.watchTurn(result.id, job);
      if (review) {
        review.completed++;
        review.elapsed = (performance.now() - review.started) / 1000;
        if (review.completed === review.total) this.finishReview(game, review);
        else if (review.completed % 12 === 0) this.checkpoint(game, review);
      }
      if (!job.pending.size) {
        this.jobs.delete(result.id);
        if (review?.segments && review.completed < review.total) this.submitNextSegment(game, review);
      }
    }
    this.redraw();
  }

  fail(id, message) {
    const job = this.jobs.get(id);
    if (!job) return;
    this.cancel(id);
    if (job.estimate) { job.estimate(); return; }
    if (job.review) {
      job.review.failedSegment = job.segmentNumber;
      this.stopReview('Review failed in segment ' + job.segmentNumber + '. ' + message + ' Start the review again to retry.', job.game);
    }
    else {
      this.live = false;
      this.cancelLive();
      toast(message);
    }
    this.redraw();
  }

  cancelLive() {
    if (this.liveId) this.cancel(this.liveId);
    this.liveId = null;
    this.liveKey = '';
    this.liveGame = null;
    clearTimeout(this.liveTimer);
    this.liveTimer = undefined;
  }

  sync() {
    const game = this.currentGame();
    if (!this.live && !this.liveId && !this.liveTimer) return;
    const key = JSON.stringify([game.current, this.signature(game, game.current), this.options().visits || this.defaults.maxVisits]);
    if (this.live && this.ready && this.liveGame === game && this.liveKey === key) return;
    this.cancelLive();
    if (!this.live || !this.ready) return;
    this.liveGame = game;
    this.liveKey = key;
    this.liveTimer = setTimeout(() => {
      try {
        const segment = analysisSegments(game, game.path(), this.defaults, analysisConfig(game, this.defaults)).at(-1);
        const turn = segment.body.moves.length;
        this.liveId = this.request(game, segment, new Map([[turn, [game.current]]]), null);
      } catch (error) {
        this.live = false;
        this.cancelLive();
        toast(error.message);
        this.redraw();
      }
    }, 140);
  }

  estimateScore(game, callback) {
    const segment = analysisSegments(game, game.path(), this.defaults, analysisConfig(game, this.defaults)).at(-1);
    return this.request(game, segment, new Map([[segment.body.moves.length, [game.current]]]), null, undefined, callback);
  }

  startReview(game, { remaining = false, speed = this.options().reviewSpeed } = {}) {
    if (!this.canReview || this.activeReviews.has(game)) return;
    const line = game.line();
    const config = analysisConfig(game, this.defaults, line);
    const review = {
      key: this.signature(game, line.at(-1).id, config) + '-' + crypto.randomUUID(),
      visits: reviewBudget({ ...this.options(), reviewSpeed: speed }, this.defaults).visits,
      speed: speed === 'quick' ? 'quick' : 'standard',
      started: performance.now(),
      config, completed: 0, total: 0, ids: line.map(node => node.id), results: new Map(), notice: komiNotice(config.komi),
    };
    if (!this.reviews.has(game)) this.reviews.set(game, new Map());
    const records = this.reviews.get(game);
    const key = this.lineKey(game, line);
    const earlier = records.get(key);
    review.previous = earlier?.previous ?? (earlier?.results.size ? earlier : undefined);
    let segments;
    try { segments = analysisSegments(game, line, this.defaults, config); }
    catch (error) {
      review.error = error.message;
      records.set(key, review);
      this.redraw();
      return;
    }
    if (remaining) {
      const { reviewResults } = this.snapshot(game, line);
      for (const segment of segments) for (const [turn, ids] of segment.targets) {
        // A Quick result must not count as Standard after a speed change.
        if (!ids.every(id => {
          const result = reviewResults.get(id);
          return result && (result.rootInfo.visits == null || result.rootInfo.visits >= review.visits);
        })) continue;
        for (const id of ids) review.results.set(id, { signature: this.signature(game, id, config), result: reviewResults.get(id) });
        segment.targets.delete(turn);
      }
      segments = segments.filter(segment => segment.targets.size);
    }
    records.set(key, review);
    review.total = segments.reduce((sum, segment) => sum + segment.targets.size, 0);
    if (review.total) {
      this.activeReviews.set(game, review);
      review.segments = segments;
      review.nextSegment = 0;
      this.submitNextSegment(game, review);
    } else this.finishReview(game, review);
    this.redraw();
  }

  checkpoint(game, review) {
    if (!review.results?.size || review.checkpoint?.results.size === review.results.size) return;
    // During a full re-run, keep the last complete review on disk until the
    // replacement finishes. A checkpoint contains only finalized positions.
    if (review.previous && !review.previous.error && review.previous.completed === review.previous.total) return;
    const { key, config, ids, results } = review;
    review.checkpoint = { key, config, ids, results: new Map(results) };
    if (this.savedReviews) this.savedReviews.set(game, this.reviewVersion(game) + 1);
    this.onCheckpoint?.();
  }

  finishReview(game, review) {
    review.checkpoint = undefined;
    review.previous = undefined;
    review.segments = undefined;
    this.activeReviews.delete(game);
    this.savedReviews?.set(game, this.reviewVersion(game) + 1);
    this.onReviewSaved?.(game);
  }

  submitNextSegment(game, review) {
    const index = review.nextSegment++;
    const segment = review.segments[index];
    this.request(game, segment, segment.targets, review, index + 1);
    review.segments[index] = undefined;
  }

  stopReview(message, onlyGame) {
    for (const [game, review] of this.activeReviews) {
      if (onlyGame && game !== onlyGame) continue;
      review.error = message || 'Review stopped.';
      this.checkpoint(game, review);
      this.activeReviews.delete(game);
      review.segments = undefined;
    }
    for (const [id, job] of this.jobs) {
      if (!job.review || job.cancelled || (onlyGame && job.game !== onlyGame)) continue;
      this.cancel(id);
    }
  }

  async install(repair = false) {
    const result = await api(repair ? 'setup?repair=1' : 'setup', { method: 'POST' });
    await this.connection.refresh();
    return result;
  }
}
