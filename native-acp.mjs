import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, isAbsolute } from 'node:path';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Rpc } from './protocol.mjs';

const run = promisify(execFile);
const state = fileURLToPath(new URL('./.local/', import.meta.url));
const app = join(state, 'Gemini T3 Task.app');
const sessions = new Map();
const rpc = new Rpc(process.stdin, process.stdout);
const modelId = 'gemini-app-task';
const models = { currentModelId: modelId, availableModels: [{ modelId, name: 'Gemini Mac App · Task' }] };
let active;
rpc.handle = async (method, params) => {
  if (method === 'initialize') return {
    protocolVersion: 1, authMethods: [], agentCapabilities: { loadSession: false },
    agentInfo: { name: modelId, title: 'T3 Link for Gemini (Mac)', version: '0.1.0' }
  };
  if (method === 'session/new') {
    if (!isAbsolute(params.cwd ?? '')) throw new Error('Expected an absolute project directory');
    const sessionId = randomUUID();
    sessions.set(sessionId, { cwd: params.cwd });
    return { sessionId, models };
  }
  if (method === 'session/set_model' && params.modelId === modelId) return {};
  if (method === 'session/cancel') {
    if (active?.id === params.sessionId) active.controller.abort();
    return {};
  }
  if (method !== 'session/prompt') throw Object.assign(new Error('Unsupported ACP method: ' + method), { code: -32601 });
  const session = sessions.get(params.sessionId);
  if (!session || active) throw new Error('Unknown session or Gemini Task busy');
  if (!params.prompt?.length || params.prompt.some(p => p.type !== 'text' || typeof p.text !== 'string')) throw new Error('Gemini Task accepts text prompts only');
  const controller = new AbortController();
  active = { id: params.sessionId, controller };
  let dir;
  try {
    await mkdir(state, { recursive: true, mode: 0o700 });
    dir = await mkdtemp(join(state, 'turn-'));
    const prompt = params.prompt.map(({ text }) => {
      const wrapped = /^<t3_code_instructions>\n[\s\S]*?\n<\/t3_code_instructions>\n\n<user_request>\n([\s\S]*)\n<\/user_request>$/.exec(text);
      return wrapped ? wrapped[1] : text;
    }).join('\n');
    if (!prompt.trim()) throw new Error('Gemini Task needs a non-empty prompt');
    await writeFile(join(dir, 'request.json'), JSON.stringify({ cwd: session.cwd, prompt, previous: session.previous, previousPrompt: session.previousPrompt }), { mode: 0o600 });
    await run('/usr/bin/open', ['-W','-n','-g','-a',app,'--args',dir], { signal: controller.signal, timeout: 625000 });
    const answer = JSON.parse(await readFile(join(dir,'result.json'),'utf8'));
    if (answer.error) throw new Error(answer.error);
    if (typeof answer.text !== 'string' || !answer.text.trim()) throw new Error('Gemini returned no readable response');
    session.previous = answer.conversation;
    session.previousPrompt = prompt;
    rpc.notify('session/update', { sessionId: params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer.text } } });
    return { stopReason: 'end_turn' };
  } catch (err) {
    if (controller.signal.aborted) return { stopReason: 'cancelled' };
    throw err;
  } finally {
    try { if (dir) await rm(dir, { recursive: true, force: true }); } finally { active = undefined; }
  }
};
rpc.onClose = () => active?.controller.abort();
process.on('SIGTERM', () => { active?.controller.abort(); process.stdin.destroy(); });
