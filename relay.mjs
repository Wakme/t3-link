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
    this.server = createServer((req, res) => this.route(req, res).catch(error => {
      if (!res.headersSent) res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }));
  }
  async start() {
    if (this.started) return;
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, '127.0.0.1', resolve);
    });
    this.started = true;
    this.port = this.server.address().port;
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
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body) > 2_000_000) throw new Error('Result too large');
      }
      const data = JSON.parse(body);
      const job = this.jobs.get(data.id);
      if (!job) { res.writeHead(409); res.end('{}'); return; }
      if (typeof data.error === 'string') job.finish(new Error(data.error));
      else if (typeof data.text === 'string') job.finish(null, data.text);
      else throw new Error('Expected text or error');
      res.end('{}'); return;
    }
    res.writeHead(404); res.end('{}');
  }
  async ask(sessionId, text, signal, options = {}) {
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
  async close() {
    for (const job of this.jobs.values()) job.finish(new Error('Bridge stopped'));
    if (!this.started) return;
    this.started = false;
    this.server.closeAllConnections();
    await new Promise(resolve => this.server.close(resolve));
  }
}
