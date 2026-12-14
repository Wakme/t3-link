import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:http';
import { randomUUID, timingSafeEqual } from 'node:crypto';

export class Relay {
  constructor({ token, port = 7677, timeoutMs = 300000 }) {
    this.token = token;
    this.port = port;
    this.timeoutMs = timeoutMs;
    this.jobs = new Map();
    this.cancelled = new Set();
    this.lastSeen = 0;
    this.started = false;
    this.proxyBaseUrl = null;
    this.server = createServer((req, res) => this.route(req, res).catch(error => {
      if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }));
    this.server.requestTimeout = 0;
  }
  async probeExistingRelay() {
    if (!this.port) return false;
    const baseUrl = `http://127.0.0.1:${this.port}`;
    try {
      const res = await fetch(`${baseUrl}/health`, {
        headers: { authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(1500),
      });
      if (!res.ok) return false;
      const body = await res.json();
      if (body?.ok === true && body?.bridge === 't3-link') {
        this.proxyBaseUrl = baseUrl;
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }
  async start() {
    if (this.started) return;
    try {
      await new Promise((resolve, reject) => {
        const onError = err => reject(err);
        this.server.once('error', onError);
        this.server.listen(this.port, '127.0.0.1', () => {
          this.server.off('error', onError);
          resolve();
        });
      });
      this.started = true;
      this.proxyBaseUrl = null;
      this.port = this.server.address().port;
    } catch (error) {
      if (error?.code === 'EADDRINUSE' && await this.probeExistingRelay()) {
        this.started = true;
        return;
      }
      throw error;
    }
  }
  async readJsonBody(req, maxBytes = 2_000_000) {
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (Buffer.byteLength(body) > maxBytes) throw new Error('Request payload too large');
    }
    return JSON.parse(body);
  }
  async route(req, res) {
    const origin = req.headers.origin;
    if (origin && !/^chrome-extension:\/\/[a-p]{32}$/.test(origin)) {
      res.writeHead(403); res.end(); return;
    }
    if (origin) res.setHeader('access-control-allow-origin', origin);
    res.setHeader('access-control-allow-headers', 'authorization, content-type');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.setHeader('cache-control', 'no-store');
    if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
    const expected = Buffer.from(`Bearer ${this.token}`);
    const actual = Buffer.from(req.headers.authorization ?? '');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      res.writeHead(401); res.end(); return;
    }
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health' && req.method === 'GET') {
      res.end(JSON.stringify({ ok: true, bridge: 't3-link', version: '0.3.0' }));
      return;
    }
    if (req.url === '/next' && req.method === 'GET') {
      this.lastSeen = Date.now();
      const job = [...this.jobs.values()].find(job => !job.delivered);
      if (job) job.delivered = true;
      const cancelled = [...this.cancelled];
      this.cancelled.clear();
      res.end(JSON.stringify({
        job: job
          ? {
              id: job.id,
              sessionId: job.sessionId,
              text: job.text,
              model: job.model,
              thinking: job.thinking,
              mode: job.mode,
            }
          : null,
        cancelled,
      }));
      return;
    }
    if (req.url === '/result' && req.method === 'POST') {
      const data = await this.readJsonBody(req);
      const job = this.jobs.get(data.id);
      if (!job) { res.writeHead(409); res.end('{}'); return; }
      if (typeof data.error === 'string') job.finish(new Error(data.error));
      else if (typeof data.text === 'string') job.finish(null, data.text);
      else throw new Error('Expected text or error');
      res.end('{}'); return;
    }
    if (req.url === '/ask' && req.method === 'POST') {
      const data = await this.readJsonBody(req);
      if (typeof data.sessionId !== 'string' || typeof data.text !== 'string') {
        res.writeHead(400);
        res.end(JSON.stringify({ error: 'Expected sessionId and text' }));
        return;
      }
      const controller = new AbortController();
      const onClose = () => {
        if (!res.writableEnded) controller.abort(new Error('Client disconnected'));
      };
      res.once('close', onClose);
      try {
        const text = await this.askLocal(data.sessionId, data.text, controller.signal, {
          model: data.model,
          thinking: data.thinking,
          mode: data.mode,
        });
        if (!res.writableEnded) res.end(JSON.stringify({ text }));
      } catch (err) {
        if (!res.writableEnded) {
          res.writeHead(controller.signal.aborted ? 499 : 502);
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        }
      } finally {
        res.off('close', onClose);
      }
      return;
    }
    res.writeHead(404); res.end('{}');
  }
  async askViaProxy(sessionId, text, signal, options) {
    const res = await fetch(`${this.proxyBaseUrl}/ask`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sessionId,
        text,
        model: options.model,
        thinking: options.thinking,
        mode: options.mode,
      }),
      signal,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(typeof data.error === 'string' ? data.error : `Shared relay error (HTTP ${res.status})`);
    }
    if (typeof data.text !== 'string') throw new Error('Invalid response from shared relay');
    return data.text;
  }
  async askLocal(sessionId, text, signal, options = {}) {
    signal.throwIfAborted();
    // A lazily started relay needs to receive the extension's first poll.
    const deadline = Date.now() + 2500;
    while (!this.lastSeen && Date.now() < deadline) await delay(100, undefined, { signal });
    if (Date.now() - this.lastSeen > 10000) throw new Error('Browser extension is offline. Open its options, pair it, and leave the Gemini browser running.');
    const id = randomUUID();
    const { model, thinking, mode } = options;
    return new Promise((resolve, reject) => {
      const abort = () => { this.cancelled.add(id); finish(signal.reason); };
      const timer = setTimeout(() => { this.cancelled.add(id); finish(new Error('Gemini browser response timed out')); }, this.timeoutMs);
      const finish = (error, answer) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        this.jobs.delete(id);
        if (error) reject(error); else resolve(answer);
      };
      this.jobs.set(id, { id, sessionId, text, model, thinking, mode, finish, delivered: false });
      signal.addEventListener('abort', abort, { once: true });
    });
  }
  async ask(sessionId, text, signal, options = {}) {
    signal.throwIfAborted();
    if (this.proxyBaseUrl) {
      try {
        return await this.askViaProxy(sessionId, text, signal, options);
      } catch (err) {
        if (signal.aborted) throw signal.reason;
        const code = err?.cause?.code ?? err?.code;
        if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || /fetch failed/i.test(String(err?.message))) {
          // Host relay exited; promote this process to host seamlessly
          this.proxyBaseUrl = null;
          this.started = false;
          await this.start();
          if (this.proxyBaseUrl) return this.askViaProxy(sessionId, text, signal, options);
          return this.askLocal(sessionId, text, signal, options);
        }
        throw err;
      }
    }
    return this.askLocal(sessionId, text, signal, options);
  }
  async close() {
    for (const job of this.jobs.values()) job.finish(new Error('Bridge stopped'));
    if (!this.started) return;
    this.started = false;
    if (this.proxyBaseUrl) {
      this.proxyBaseUrl = null;
      return;
    }
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }
}
