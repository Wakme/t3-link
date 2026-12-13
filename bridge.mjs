#!/usr/bin/env node
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';
import { Rpc } from './protocol.mjs';
import { Relay } from './relay.mjs';
import {
  buildConfigOptions,
  buildSessionSetup,
  createSessionState,
  isValidModeId,
  isValidModelId,
  isValidThoughtLevel,
} from './models.mjs';

const root = dirname(fileURLToPath(import.meta.url));
const stateDir = resolve(root, '.local');
mkdirSync(stateDir, { recursive: true, mode: 0o700 });
const tokenFile = resolve(stateDir, 'pairing-token');
if (!existsSync(tokenFile)) writeFileSync(tokenFile, randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' });
const token = readFileSync(tokenFile, 'utf8').trim();
const port = Number(process.env.GEMINI_BRIDGE_PORT ?? 7677);
const timeoutMs = Number(process.env.GEMINI_BRIDGE_TIMEOUT_MS ?? 300000);

if (process.argv.includes('--setup')) {
  console.log(
    `Pairing token file: ${tokenFile}\n` +
    `Extension folder: ${resolve(root, 'extension')}\n` +
    `ACP executable: ${process.execPath}\n` +
    `ACP argument: ${resolve(root, 'provider.mjs')}\n` +
    `Port: ${port}`,
  );
  process.exit(0);
}

const relay = new Relay({ token, port, timeoutMs });
let relayReady;
function ensureRelay() {
  if (!relayReady) {
    relayReady = relay.start().then(() => {
      console.error(`Gemini bridge listening on 127.0.0.1:${relay.port}; pair the browser extension. Token file: ${tokenFile}`);
    }, error => {
      relayReady = undefined;
      if (error.code === 'EADDRINUSE') {
        throw new Error(`Port ${port} is in use. Close the other Gemini Web provider session first.`);
      }
      throw error;
    });
  }
  return relayReady;
}

const rpc = new Rpc(process.stdin, process.stdout);
const sessions = new Map();
let active;

const update = (sessionId, data) => rpc.notify('session/update', { sessionId, update: data });
const message = (sessionId, text) => update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
const invalidParams = msg => Object.assign(new Error(msg), { code: -32602 });

rpc.handle = async (method, params) => {
  if (method === 'initialize') {
    return {
      protocolVersion: 1,
      agentInfo: { name: 't3-link', title: 'T3 Link · Gemini Web', version: '0.2.0' },
      agentCapabilities: { loadSession: false, promptCapabilities: { image: false, audio: false, embeddedContext: false } },
      authMethods: [],
    };
  }
  if (method === 'session/new') {
    if (!isAbsolute(params.cwd ?? '')) throw invalidParams('ACP cwd must be an absolute path');
    const id = randomUUID();
    const state = createSessionState();
    sessions.set(id, state);
    return { sessionId: id, ...buildSessionSetup(state) };
  }

  const session = sessions.get(params.sessionId);
  if (!session) throw invalidParams('Unknown session; create a new session');

  if (method === 'session/cancel') {
    if (active?.sessionId === params.sessionId) active.controller.abort(new Error('Cancelled by T3'));
    return {};
  }
  if (method === 'session/set_model') {
    if (!isValidModelId(params.modelId)) throw invalidParams(`Unknown model: ${params.modelId}`);
    if (active?.sessionId === params.sessionId) throw new Error('Wait for the current turn to finish before switching models');
    session.modelId = params.modelId;
    return {};
  }
  if (method === 'session/set_mode') {
    if (!isValidModeId(params.modeId)) throw invalidParams(`Unknown mode: ${params.modeId}`);
    if (active?.sessionId === params.sessionId) throw new Error('Wait for the current turn to finish before switching modes');
    session.mode = params.modeId;
    return {};
  }
  if (method === 'session/set_config_option') {
    const { configId, value } = params;
    if (active?.sessionId === params.sessionId) throw new Error('Wait for the current turn to finish before changing options');
    if (configId === 'model') {
      if (!isValidModelId(value)) throw invalidParams(`Unknown model: ${value}`);
      session.modelId = value;
    } else if (configId === 'thought_level') {
      if (!isValidThoughtLevel(value)) throw invalidParams(`Unknown thinking level: ${value}`);
      session.thoughtLevel = value;
    } else if (configId === 'mode') {
      if (!isValidModeId(value)) throw invalidParams(`Unknown mode: ${value}`);
      session.mode = value;
    } else {
      throw invalidParams(`Unknown config option: ${configId}`);
    }
    return { configOptions: buildConfigOptions(session) };
  }

  if (method !== 'session/prompt') {
    throw Object.assign(new Error(`Unsupported ACP method: ${method}`), { code: -32601 });
  }
  if (active) throw new Error('Only one prompt can run at a time');
  if (!Array.isArray(params.prompt) || params.prompt.some(block => block.type !== 'text')) {
    throw invalidParams('This bridge accepts text prompts only');
  }

  const controller = new AbortController();
  const { signal } = controller;
  active = { sessionId: params.sessionId, controller };
  try {
    const prompt = params.prompt.map(({ text }) => {
      if (typeof text !== 'string') throw invalidParams('Expected a text prompt');
      const wrapped = /^<t3_code_instructions>\n[\s\S]*?\n<\/t3_code_instructions>\n\n<user_request>\n([\s\S]*)\n<\/user_request>$/.exec(text);
      return wrapped ? wrapped[1] : text;
    }).join('\n');
    if (!prompt.trim()) throw invalidParams('Expected a non-empty prompt');

    await ensureRelay();
    const answer = await relay.ask(params.sessionId, prompt, signal, {
      model: session.modelId,
      thinking: session.thoughtLevel,
      mode: session.mode,
    });
    signal.throwIfAborted();
    message(params.sessionId, answer);
    return { stopReason: 'end_turn' };
  } catch (error) {
    if (signal.aborted) return { stopReason: 'cancelled' };
    message(params.sessionId, `Bridge error: ${error.message}`);
    return { stopReason: 'end_turn' };
  } finally {
    active = undefined;
  }
};

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  active?.controller.abort(new Error('Bridge stopped'));
  await relay.close();
  process.exit(0);
}
rpc.onClose = shutdown;
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
