export async function api(path, { method = 'GET', body, headers = {}, signal, keepalive } = {}) {
  const response = await fetch('/api/' + path, {
    method, signal, keepalive, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: typeof body === 'string' ? body : body === undefined ? undefined : JSON.stringify(body),
  });
  const type = response.headers.get('content-type') ?? '';
  const result = type.includes('json') ? await response.json() : await response.text();
  if (!response.ok) {
    const error = new Error(result?.message || result?.error || 'Request failed (' + response.status + ')');
    error.status = response.status;
    error.data = result;
    throw error;
  }
  return result;
}

export class EngineConnection {
  constructor(handlers) {
    this.handlers = handlers;
    this.online = false;
    this.shared = Boolean(globalThis.BroadcastChannel && navigator.locks);
    this.connect();
    window.addEventListener('pagehide', () => this.disconnect());
    window.addEventListener('pageshow', event => { if (event.persisted) this.connect(); });
  }

  connect() {
    if (this.shared) {
      const channel = this.channel = new BroadcastChannel('goban-katago-events');
      channel.onmessage = ({ data }) => {
        if (data.type === 'hello') {
          if (this.leader && this.stream?.readyState === EventSource.OPEN) channel.postMessage({ type: 'available' });
        } else if (data.type === 'available') {
          if (!this.online) this.deliver('connection', true);
        } else this.deliver(data.type, data.value);
      };
      channel.postMessage({ type: 'hello' });
      const election = this.election = new AbortController();
      navigator.locks.request('goban-katago-event-source', { signal: election.signal }, async () => {
        if (election.signal.aborted) return;
        this.leader = true;
        this.openStream();
        await new Promise(resolve => election.signal.addEventListener('abort', resolve, { once: true }));
      }).catch(error => {
        if (error.name === 'AbortError') return;
        this.channel?.close();
        this.channel = null;
        this.shared = false;
        this.openStream();
      });
    } else this.openStream();
    this.refresh();
    this.poll = setInterval(() => this.refresh(), 4000);
  }

  disconnect() {
    clearInterval(this.poll);
    this.stream?.close();
    this.stream = null;
    this.channel?.close();
    this.channel = null;
    this.leader = false;
    this.election?.abort();
    this.deliver('connection', false);
  }

  deliver(type, value) {
    if (type === 'connection') {
      if (!value && !this.online) return;
      this.online = value;
    } else if (type === 'status') this.refreshSerial = (this.refreshSerial ?? 0) + 1;
    this.handlers[type]?.(value);
  }

  relay(type, value) {
    this.channel?.postMessage({ type, value });
    this.deliver(type, value);
  }

  openStream() {
    if (this.stream || (this.shared && !this.leader)) return;
    const stream = this.stream = new EventSource('/api/events');
    stream.onopen = () => {
      this.relay('connection', true);
      this.refresh();
    };
    stream.onerror = () => {
      if (stream.readyState === EventSource.CLOSED) this.stream = null;
      const wasOnline = this.online;
      this.relay('connection', false);
      if (wasOnline) this.refresh();
    };
    for (const name of ['status', 'analysis', 'analysisError']) {
      stream.addEventListener(name, event => {
        let result;
        try { result = JSON.parse(event.data); } catch { return; }
        this.relay(name, result);
      });
    }
  }

  async refresh() {
    this.openStream();
    const serial = this.refreshSerial = (this.refreshSerial ?? 0) + 1;
    try {
      const result = await api('status', { signal: AbortSignal.timeout(3000) });
      if (serial !== this.refreshSerial) return;
      if (typeof result?.engine !== 'string') throw new Error('Backend unavailable');
      this.handlers.status(result);
    } catch {
      if (serial === this.refreshSerial && !this.online) this.handlers.status(null);
    }
  }
}
