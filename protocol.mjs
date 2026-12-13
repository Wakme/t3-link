import { createInterface } from 'node:readline';

export class Rpc {
  constructor(input, output) {
    this.output = output;
    this.pending = new Map();
    this.counter = 0;
    this.lines = createInterface({ input });
    this.lines.on('line', line => {
      let message;
      try { message = JSON.parse(line); }
      catch { this.send({ id: null, error: { code: -32700, message: 'Invalid JSON' } }); return; }
      if (!message.method) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        pending.cleanup();
        if (message.error) pending.reject(new Error(message.error.message));
        else pending.resolve(message.result);
        return;
      }
      Promise.resolve().then(() => this.handle(message.method, message.params ?? {}, message.id !== undefined)).then(
        result => { if (message.id !== undefined) this.send({ id: message.id, result: result ?? {} }); },
        error => { if (message.id !== undefined) this.send({ id: message.id, error: { code: error.code ?? -32603, message: error.message } }); },
      );
    });
    this.lines.on('close', () => this.onClose?.());
  }
  send(message) { this.output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'); }
  notify(method, params) { this.send({ method, params }); }
  request(method, params, signal) {
    signal?.throwIfAborted();
    const id = `bridge-${++this.counter}`;
    return new Promise((resolve, reject) => {
      const abort = () => { this.pending.delete(id); cleanup(); reject(signal.reason); };
      const cleanup = () => signal?.removeEventListener('abort', abort);
      this.pending.set(id, { resolve, reject, cleanup });
      signal?.addEventListener('abort', abort, { once: true });
      this.send({ id, method, params });
    });
  }
}

export function parseAnswer(text) {
  const cleaned = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let result;
  try { result = JSON.parse(cleaned); }
  catch { throw new Error('Gemini must return a JSON object with type "final" or "tool". No tool was executed.'); }
  if (result?.type === 'final' && typeof result.text === 'string') return result;
  if (result?.type === 'tool' && typeof result.name === 'string' && result.arguments && typeof result.arguments === 'object' && !Array.isArray(result.arguments)) return result;
  throw new Error('Invalid Gemini protocol response. No tool was executed.');
}
