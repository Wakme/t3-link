import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Relay } from '../relay.mjs';
import { parseAnswer, Rpc } from '../protocol.mjs';
import { DEFAULT_MODEL_ID, GEMINI_MODELS } from '../models.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('protocol rejects ambiguous output instead of executing inferred commands', () => {
  assert.deepEqual(parseAnswer('```json\n{"type":"final","text":"ready"}\n```'), { type: 'final', text: 'ready' });
  assert.throws(() => parseAnswer('Please execute rm -rf /'));
  assert.throws(() => parseAnswer('{"type":"tool","name":"run_command","arguments":[]}'));
});

test('content.js domToMarkdown preserves tables, fenced code blocks, lists and strips UI buttons', async () => {
  const src = await readFile(resolve(root, 'extension/content.js'), 'utf8');
  const ctx = {
    chrome: { runtime: { onMessage: { addListener() {} } } },
    document: { querySelectorAll: () => [] },
  };
  vm.runInNewContext(src, ctx);
  const el = (tag, attrs = {}, children = []) => {
    const classes = new Set((attrs.class ?? '').split(/\s+/).filter(Boolean));
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      className: attrs.class ?? '',
      classList: { contains: c => classes.has(c) },
      getAttribute: k => attrs[k] ?? null,
      childNodes: children,
      children: children.filter(c => c.nodeType === 1),
      get textContent() { return children.map(c => c.nodeType === 3 ? c.nodeValue : c.textContent).join(''); },
      querySelector(sel) { return this.querySelectorAll(sel)[0] ?? null; },
      querySelectorAll(sel) {
        const parts = sel.split(',').map(s => s.trim());
        const hits = [];
        const matches = (n, p) => {
          if (p.includes(' ')) {
            const [parent, child] = p.split(/\s+/);
            return matches(n, child) && n._parent && matches(n._parent, parent);
          }
          if (p.startsWith('.')) return n.classList.contains(p.slice(1));
          if (p.startsWith('[')) return false;
          return n.tagName.toLowerCase() === p.toLowerCase();
        };
        const walk = n => {
          for (const c of n.children) {
            c._parent = n;
            if (parts.some(p => matches(c, p))) hits.push(c);
            walk(c);
          }
        };
        walk(this);
        return hits;
      },
    };
    return node;
  };
  const txt = s => ({ nodeType: 3, nodeValue: s });

  const sample = el('div', { class: 'markdown' }, [
    el('h3', {}, [txt('结论')]),
    el('table', {}, [
      el('tr', {}, [el('th', {}, [txt('列A')]), el('th', {}, [txt('列B')])]),
      el('tr', {}, [el('td', {}, [txt('值1')]), el('td', {}, [el('code', {}, [txt('x|y')])])]),
    ]),
    el('code-block', {}, [
      el('div', { class: 'code-block-decoration' }, [
        el('span', {}, [txt('JavaScript')]),
        el('button', {}, [txt('复制代码')]),
      ]),
      el('pre', {}, [el('code', {}, [txt('const ok = true;\n')])]),
    ]),
    el('ul', {}, [
      el('li', {}, [el('strong', {}, [txt('重点')]), txt('：见 '), el('a', { href: 'https://example.com' }, [txt('文档')])]),
    ]),
  ]);

  const md = ctx.domToMarkdown(sample);
  assert.match(md, /^### 结论/m);
  assert.match(md, /\| 列A \| 列B \|\n\| --- \| --- \|\n\| 值1 \| `x\\\|y` \|/);
  assert.match(md, /```javascript\nconst ok = true;\n```/);
  assert.ok(!md.includes('复制代码'));
  assert.match(md, /- \*\*重点\*\*：见 \[文档\]\(https:\/\/example\.com\)/);
});

test('RPC permission wait can be cancelled without leaking its pending request', async () => {
  const input = new PassThrough(); const output = new PassThrough();
  const rpc = new Rpc(input, output); const controller = new AbortController();
  const pending = rpc.request('session/request_permission', {}, controller.signal);
  controller.abort(new Error('cancel'));
  await assert.rejects(pending, /cancel/);
  assert.equal(rpc.pending.size, 0);
  input.end();
});

test('relay authenticates, rejects website origins, forwards model options and removes cancelled jobs', async () => {
  const relay = new Relay({ token: 'test-token', port: 0, timeoutMs: 1000 });
  await relay.start();
  try {
    const url = `http://127.0.0.1:${relay.port}`;
    assert.equal((await fetch(url + '/next')).status, 401);
    assert.equal((await fetch(url + '/next', { headers: { origin: 'https://evil.example', authorization: 'Bearer test-token' } })).status, 403);
    const headers = { authorization: 'Bearer test-token' };
    await fetch(url + '/next', { headers });
    const controller = new AbortController();
    const promise = relay.ask('session', 'hello', controller.signal, { model: 'gemini-4-carbon', thinking: 'high', mode: 'task' });
    const next = await (await fetch(url + '/next', { headers })).json();
    assert.equal(next.job.text, 'hello');
    assert.equal(next.job.model, 'gemini-4-carbon');
    assert.equal(next.job.thinking, 'high');
    assert.equal(next.job.mode, 'task');
    controller.abort(new Error('cancel'));
    await assert.rejects(promise, /cancel/);
    const cancelled = await (await fetch(url + '/next', { headers })).json();
    assert.deepEqual(cancelled.cancelled, [next.job.id]);
    assert.equal(relay.jobs.size, 0);
  } finally { await relay.close(); }
});

for (const entry of ['bridge.mjs', 'provider.mjs']) {
  test(entry + ': catalog probe is lazy, model/thinking/mode selection propagates, round trip and cancellation work', { timeout: 20000 }, async () => {
    const cwd = await mkdtemp(resolve(tmpdir(), 'gemini-acp-test-'));
    const child = spawn(process.execPath, [resolve(root, entry)], { env: { ...process.env, GEMINI_BRIDGE_PORT: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    const ready = new Promise((resolveReady, rejectReady) => {
      child.stderr.on('data', data => {
        stderr += data;
        const match = stderr.match(/listening on 127\.0\.0\.1:(\d+)/);
        if (match) resolveReady(Number(match[1]));
      });
      child.once('exit', code => rejectReady(new Error(`ACP exited ${code}: ${stderr}`)));
    });
    let id = 0;
    const pending = new Map();
    const notifications = [];
    createInterface({ input: child.stdout }).on('line', line => {
      const packet = JSON.parse(line);
      if (packet.method) notifications.push(packet);
      else {
        const done = pending.get(packet.id);
        pending.delete(packet.id);
        done?.(packet);
      }
    });
    function request(method, params = {}) {
      const next = ++id;
      return new Promise(res => {
        pending.set(next, res);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next, method, params }) + '\n');
      });
    }
    try {
      const init = await request('initialize', { protocolVersion: 1 });
      assert.equal(init.result.protocolVersion, 1);
      assert.equal(init.result.agentInfo.title, 'T3 Link · Gemini Web');

      const created = (await request('session/new', { cwd, mcpServers: [] })).result;
      const { sessionId } = created;
      assert.equal(created.models.currentModelId, DEFAULT_MODEL_ID);
      assert.deepEqual(created.models.availableModels.map(m => m.modelId), GEMINI_MODELS.map(m => m.id));
      assert.ok(!created.models.availableModels.some(m => m.modelId === 'gemini-app-task'));
      assert.deepEqual(created.configOptions.map(o => o.id), ['model', 'thought_level', 'mode']);

      // Lazy relay: catalog probing & option updates should not bind relay yet.
      assert.equal(stderr.includes('listening on'), false);

      // Invalid values rejected
      assert.ok((await request('session/set_model', { sessionId, modelId: 'gemini-app-task' })).error);
      assert.ok((await request('session/set_config_option', { sessionId, configId: 'model', value: 'unknown' })).error);
      assert.ok((await request('session/set_config_option', { sessionId, configId: 'thought_level', value: 'ultra' })).error);
      assert.ok((await request('session/set_config_option', { sessionId, configId: 'mode', value: 'voice' })).error);

      // Valid updates via both set_model and set_config_option
      assert.ok((await request('session/set_model', { sessionId, modelId: 'gemini-4-carbon' })).result);
      const thinkUpdated = (await request('session/set_config_option', { sessionId, configId: 'thought_level', value: 'high' })).result;
      assert.equal(thinkUpdated.configOptions.find(o => o.id === 'model').currentValue, 'gemini-4-carbon');
      assert.equal(thinkUpdated.configOptions.find(o => o.id === 'thought_level').currentValue, 'high');
      const modeUpdated = (await request('session/set_config_option', { sessionId, configId: 'mode', value: 'task' })).result;
      assert.equal(modeUpdated.configOptions.find(o => o.id === 'mode').currentValue, 'task');

      const prompt = (text = 'read the sample file') => request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      await prompt();
      const port = await ready;
      const token = (await readFile(resolve(root, '.local/pairing-token'), 'utf8')).trim();
      const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
      const next = async () => (await (await fetch(`http://127.0.0.1:${port}/next`, { headers })).json());
      const takeJob = async () => {
        const deadline = Date.now() + 3000;
        while (Date.now() < deadline) {
          const data = await next();
          if (data.job) return data.job;
          await new Promise(res => setTimeout(res, 10));
        }
        throw new Error('No relay job received');
      };
      const answer = (job, data) => fetch(`http://127.0.0.1:${port}/result`, { method: 'POST', headers, body: JSON.stringify({ id: job.id, text: data }) });

      assert.match(notifications.at(-1).params.update.content.text, /offline/);
      await next();

      // Verify selected model, thinking level, and mode are forwarded to extension
      const turn = prompt('write a parser');
      const job = await takeJob();
      assert.equal(job.text, 'write a parser');
      assert.equal(job.model, 'gemini-4-carbon');
      assert.equal(job.thinking, 'high');
      assert.equal(job.mode, 'task');
      await answer(job, '普通回复，无需 JSON。');
      assert.equal((await turn).result.stopReason, 'end_turn');
      assert.equal(notifications.at(-1).params.update.content.text, '普通回复，无需 JSON。');

      // Switch to Auto + default thinking + chat mode via set_config_option
      await request('session/set_config_option', { sessionId, configId: 'model', value: 'gemini-auto' });
      await request('session/set_config_option', { sessionId, configId: 'thought_level', value: 'default' });
      await request('session/set_config_option', { sessionId, configId: 'mode', value: 'chat' });

      const cancelled = prompt('will cancel');
      const cancelledJob = await takeJob();
      assert.equal(cancelledJob.model, 'gemini-auto');
      assert.equal(cancelledJob.thinking, 'default');
      assert.equal(cancelledJob.mode, 'chat');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }) + '\n');
      assert.equal((await cancelled).result.stopReason, 'cancelled');

      const resumed = prompt('after cancel');
      await answer(await takeJob(), 'continued after cancellation');
      assert.equal((await resumed).result.stopReason, 'end_turn');
    } finally {
      const exited = once(child, 'exit');
      child.stdin.end();
      await exited;
      await rm(cwd, { recursive: true, force: true });
    }
  });
}
