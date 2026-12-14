import { createInterface } from 'node:readline';

export class ProtocolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ProtocolError';
  }
}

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

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateCallEntry(entry, label) {
  if (!isPlainObject(entry)) {
    throw new ProtocolError(`${label} must be an object with "name" and "arguments". No tool was executed.`);
  }
  if (typeof entry.name !== 'string' || !entry.name.trim()) {
    throw new ProtocolError(`${label}.name must be a non-empty string. No tool was executed.`);
  }
  const args = entry.arguments === undefined ? {} : entry.arguments;
  if (!isPlainObject(args)) {
    throw new ProtocolError(`${label}.arguments must be a JSON object. No tool was executed.`);
  }
  return { name: entry.name.trim(), arguments: args };
}

function validateParsedProtocol(obj, preamble = '') {
  if (!isPlainObject(obj)) return null;
  if (obj.type === 'final') {
    if (typeof obj.text !== 'string') {
      throw new ProtocolError('Final JSON object must contain string "text". No tool was executed.');
    }
    return { type: 'final', text: obj.text };
  }
  if (obj.type === 'tool') {
    const call = validateCallEntry(obj, 'tool');
    return {
      type: 'tool',
      name: call.name,
      arguments: call.arguments,
      calls: [call],
      ...(preamble ? { preamble } : {}),
    };
  }
  if (obj.type === 'tools') {
    if (!Array.isArray(obj.calls) || obj.calls.length === 0) {
      throw new ProtocolError('Batch tool object must contain a non-empty "calls" array. No tool was executed.');
    }
    const calls = obj.calls.map((c, i) => validateCallEntry(c, `calls[${i}]`));
    return {
      type: 'tools',
      calls,
      ...(preamble ? { preamble } : {}),
    };
  }
  return null;
}

const WHOLE_FENCE_RE = /^```(?:t3-tool|json)?\s*\n?([\s\S]*?)\n?```$/i;
const WHOLE_BARE_LABEL_RE = /^(?:json|t3-tool)(?:\s*\n\s*(?:复制代码|copy\s*code))?\s*\n(\{[\s\S]*\})$/i;
const TRAILING_FENCE_RE = /^([\s\S]{1,280}?)\n+```(t3-tool|json)\s*\n([\s\S]*?)\n```$/i;
const TRAILING_BARE_LABEL_RE = /^([\s\S]{1,280}?)\n+(?:json|t3-tool)(?:\s*\n\s*(?:复制代码|copy\s*code))?\s*\n(\{[\s\S]*\})$/i;
const LOOKS_LIKE_TOOL_JSON_RE = /^\{\s*"type"\s*:\s*"(?:tools?|final)"/;

export function parseAnswer(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return { type: 'final', text: '' };

  // 1. Entire response is a single JSON object (optionally wrapped in ```json / ```t3-tool or bare "JSON\n{...}" from innerText)
  const fenceMatch = WHOLE_FENCE_RE.exec(trimmed);
  const bareLabelMatch = !fenceMatch ? WHOLE_BARE_LABEL_RE.exec(trimmed) : null;
  const candidate = fenceMatch ? fenceMatch[1].trim() : bareLabelMatch ? bareLabelMatch[1].trim() : trimmed;
  if (candidate.startsWith('{') && candidate.endsWith('}')) {
    let parsed;
    try {
      parsed = JSON.parse(candidate);
    } catch (err) {
      if (LOOKS_LIKE_TOOL_JSON_RE.test(candidate) || /^```t3-tool\b/i.test(trimmed)) {
        throw new ProtocolError(`Malformed tool JSON: ${err.message}. No tool was executed.`);
      }
      return { type: 'final', text: trimmed };
    }
    const validated = validateParsedProtocol(parsed);
    if (validated) return validated;
    if (typeof parsed?.type === 'string' && ['tool', 'tools', 'final'].includes(parsed.type)) {
      throw new ProtocolError('Invalid Gemini protocol response. No tool was executed.');
    }
    return { type: 'final', text: trimmed };
  }

  // Detect truncated tool JSON that didn't close its brace or fence
  if (LOOKS_LIKE_TOOL_JSON_RE.test(candidate) || /^```t3-tool\b/i.test(trimmed)) {
    throw new ProtocolError('Incomplete tool JSON object. No tool was executed.');
  }

  // 2. Short single-step preamble followed by a trailing ```t3-tool / ```json block or bare "JSON\n{...}" block
  const trailing = TRAILING_FENCE_RE.exec(trimmed);
  if (trailing) {
    const [, rawPreamble, lang, blockBody] = trailing;
    const preamble = rawPreamble.trim();
    if (!preamble.includes('```')) {
      const inner = blockBody.trim();
      if (inner.startsWith('{') && inner.endsWith('}')) {
        try {
          const parsed = JSON.parse(inner);
          if (parsed?.type === 'tool' || parsed?.type === 'tools') {
            return validateParsedProtocol(parsed, preamble);
          }
        } catch (err) {
          if (lang.toLowerCase() === 't3-tool' || LOOKS_LIKE_TOOL_JSON_RE.test(inner)) {
            throw new ProtocolError(`Malformed tool JSON: ${err.message}. No tool was executed.`);
          }
        }
      } else if (lang.toLowerCase() === 't3-tool') {
        throw new ProtocolError('Incomplete t3-tool JSON block. No tool was executed.');
      }
    }
  }

  const trailingBare = TRAILING_BARE_LABEL_RE.exec(trimmed);
  if (trailingBare) {
    const [, rawPreamble, blockBody] = trailingBare;
    const preamble = rawPreamble.trim();
    if (!preamble.includes('```')) {
      const inner = blockBody.trim();
      try {
        const parsed = JSON.parse(inner);
        if (parsed?.type === 'tool' || parsed?.type === 'tools') {
          return validateParsedProtocol(parsed, preamble);
        }
      } catch (err) {
        if (LOOKS_LIKE_TOOL_JSON_RE.test(inner)) {
          throw new ProtocolError(`Malformed tool JSON: ${err.message}. No tool was executed.`);
        }
      }
    }
  }

  // 3. Otherwise treat as a normal direct Markdown final answer (never infer commands from prose)
  return { type: 'final', text: trimmed };
}
