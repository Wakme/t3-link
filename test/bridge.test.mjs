import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { PassThrough } from 'node:stream';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Relay } from '../relay.mjs';
import { parseAnswer, ProtocolError, Rpc } from '../protocol.mjs';
import { DEFAULT_MODEL_ID, GEMINI_MODELS } from '../models.mjs';
import { executeEditFile } from '../runtime/agy-file-tools.js';
import { McpClientManager } from '../mcp-client.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

test('protocol supports direct Markdown, final/tool/batch JSON, preamble+fence, and rejects malformed tool JSON', () => {
  assert.deepEqual(parseAnswer('```json\n{"type":"final","text":"ready"}\n```'), { type: 'final', text: 'ready' });
  assert.deepEqual(parseAnswer('Please execute rm -rf /'), { type: 'final', text: 'Please execute rm -rf /' });
  assert.deepEqual(
    parseAnswer('```json\n{"type":"tool","name":"read_file","arguments":{"Path":"/tmp/a"}}\n```'),
    { type: 'tool', name: 'read_file', arguments: { Path: '/tmp/a' }, calls: [{ name: 'read_file', arguments: { Path: '/tmp/a' } }] },
  );
  assert.deepEqual(
    parseAnswer('{"type":"tools","calls":[{"name":"read_file","arguments":{"Path":"/tmp/a"}},{"name":"run_command","arguments":{"CommandLine":"ls","toolSummary":"List","WaitMsBeforeAsync":5000}}]}'),
    {
      type: 'tools',
      calls: [
        { name: 'read_file', arguments: { Path: '/tmp/a' } },
        { name: 'run_command', arguments: { CommandLine: 'ls', toolSummary: 'List', WaitMsBeforeAsync: 5000 } },
      ],
    },
  );
  const withPreamble = parseAnswer('我先查看文件：\n```json\n{"type":"tool","name":"read_file","arguments":{"Path":"/tmp/a"}}\n```');
  assert.equal(withPreamble.type, 'tool');
  assert.equal(withPreamble.preamble, '我先查看文件：');
  assert.equal(withPreamble.name, 'read_file');

  const bareJsonHeader = parseAnswer('JSON\n{\n  "type": "tool",\n  "name": "read_file",\n  "arguments": { "Path": "/tmp/a" }\n}');
  assert.equal(bareJsonHeader.type, 'tool');
  assert.equal(bareJsonHeader.name, 'read_file');

  const bareCopyHeader = parseAnswer('JSON\n复制代码\n{"type":"tools","calls":[{"name":"read_file","arguments":{"Path":"/tmp/a"}}]}');
  assert.equal(bareCopyHeader.type, 'tools');
  assert.equal(bareCopyHeader.calls.length, 1);

  assert.throws(() => parseAnswer('{"type":"tool","name":"run_command","arguments":[]}'), ProtocolError);
  assert.throws(() => parseAnswer('{"type":"tools","calls":[]}'), ProtocolError);
  assert.throws(() => parseAnswer('{"type":"tool","name":"read_file","arguments":{"Path":"/tmp/a"'), ProtocolError);
});

test('edit_file supports atomic multi-hunk Edits and rejects missing or overlapping targets', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 't3-link-edit-'));
  const file = resolve(dir, 'sample.txt');
  try {
    await writeFile(file, 'alpha\nbeta\ngamma\ndelta\n', 'utf8');
    const res = executeEditFile({
      Path: file,
      Edits: [
        { Target: 'alpha', Replacement: 'ALPHA' },
        { Target: 'delta', Replacement: 'DELTA' },
      ],
    });
    assert.match(res.text, /Made 2 replacements/);
    assert.equal(await readFile(file, 'utf8'), 'ALPHA\nbeta\ngamma\nDELTA\n');

    assert.throws(
      () => executeEditFile({
        Path: file,
        Edits: [
          { Target: 'beta', Replacement: 'BETA' },
          { Target: 'nonexistent', Replacement: 'NOPE' },
        ],
      }),
      /Edits\[1\]/,
    );
    // File untouched after failed multi-hunk edit
    assert.equal(await readFile(file, 'utf8'), 'ALPHA\nbeta\ngamma\nDELTA\n');

    assert.throws(
      () => executeEditFile({
        Path: file,
        Edits: [
          { Target: 'ALPHA\nbeta', Replacement: 'X' },
          { Target: 'beta\ngamma', Replacement: 'Y' },
        ],
      }),
      /overlapping edits/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
  test(entry + ': lazy probe, model options, local agy tools, Code Mode, update_steps, permissions, repair & cancel', { timeout: 25000 }, async () => {
    const cwd = await mkdtemp(resolve(tmpdir(), 'gemini-acp-test-'));
    const sampleFile = resolve(cwd, 'notes.txt');
    await writeFile(sampleFile, 'hello\nworld\n', 'utf8');

    const child = spawn(process.execPath, [resolve(root, entry)], {
      env: { ...process.env, GEMINI_BRIDGE_PORT: '0', GEMINI_BRIDGE_ISOLATE_HOME: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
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
    const permissionRequests = [];
    let permissionMode = 'allow_always';

    createInterface({ input: child.stdout }).on('line', line => {
      const packet = JSON.parse(line);
      if (packet.method === 'session/request_permission') {
        permissionRequests.push(packet.params);
        const optionId = permissionMode === 'reject' ? 'reject' : permissionMode;
        child.stdin.write(JSON.stringify({
          jsonrpc: '2.0',
          id: packet.id,
          result: { outcome: { outcome: 'selected', optionId } },
        }) + '\n');
      } else if (packet.method) {
        notifications.push(packet);
      } else {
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
      assert.equal(init.result.agentCapabilities.mcpCapabilities.http, true);

      const created = (await request('session/new', { cwd, mcpServers: [] })).result;
      const { sessionId } = created;
      assert.equal(created.models.currentModelId, DEFAULT_MODEL_ID);
      assert.deepEqual(created.models.availableModels.map(m => m.modelId), GEMINI_MODELS.map(m => m.id));
      assert.deepEqual(created.configOptions.map(o => o.id), ['model', 'thought_level', 'mode']);

      // Lazy relay: catalog probing & option updates should not bind relay yet.
      assert.equal(stderr.includes('listening on'), false);

      // Invalid values rejected
      assert.ok((await request('session/set_model', { sessionId, modelId: 'gemini-app-task' })).error);
      assert.ok((await request('session/set_config_option', { sessionId, configId: 'thought_level', value: 'ultra' })).error);

      // Valid updates
      assert.ok((await request('session/set_model', { sessionId, modelId: 'gemini-4-carbon' })).result);
      await request('session/set_config_option', { sessionId, configId: 'thought_level', value: 'high' });
      await request('session/set_config_option', { sessionId, configId: 'mode', value: 'task' });

      const prompt = text => request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
      await prompt('offline check');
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

      // Turn 1: full multi-tool agy loop (update_steps + read_file + edit_file Edits + execute Code Mode + malformed repair)
      const turn = prompt('inspect and update notes.txt');
      const job1 = await takeJob();
      assert.equal(job1.model, 'gemini-4-carbon');
      assert.equal(job1.thinking, 'high');
      assert.equal(job1.mode, 'task');
      assert.match(job1.text, new RegExp(cwd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
      assert.match(job1.text, /notes\.txt/);
      assert.match(job1.text, /"name":"read_file"/);
      assert.match(job1.text, /"name":"execute"/);
      assert.match(job1.text, /"name":"update_steps"/);

      // Step 1a: batch update_steps + read_file
      await answer(job1, JSON.stringify({
        type: 'tools',
        calls: [
          { name: 'update_steps', arguments: { steps: [{ title: 'Read notes', status: 'in_progress' }, { title: 'Edit notes', status: 'pending' }] } },
          { name: 'read_file', arguments: { Path: sampleFile } },
        ],
      }));

      const job2 = await takeJob();
      assert.match(job2.text, /1: hello/);
      assert.match(job2.text, /2: world/);
      // Plan notification emitted for update_steps without permission prompt
      assert.ok(notifications.some(n => n.params?.update?.sessionUpdate === 'plan'));
      assert.equal(permissionRequests.length, 1);
      assert.equal(permissionRequests[0].toolCall.kind, 'read');

      // Step 1b: malformed JSON triggers automatic self-healing nudge
      await answer(job2, '{"type":"tool","name":"edit_file","arguments":{broken');
      const jobRepair = await takeJob();
      assert.match(jobRepair.text, /Protocol error:/);

      // Step 1c: multi-hunk edit_file + Code Mode execute
      await answer(jobRepair, JSON.stringify({
        type: 'tools',
        calls: [
          {
            name: 'edit_file',
            arguments: {
              Path: sampleFile,
              Edits: [
                { Target: 'hello', Replacement: 'HELLO' },
                { Target: 'world', Replacement: 'WORLD' },
              ],
            },
          },
          {
            name: 'execute',
            arguments: {
              code: `const r = await tools.read_file({ Path: ${JSON.stringify(sampleFile)} }); return r.text;`,
            },
          },
        ],
      }));

      const job3 = await takeJob();
      assert.match(job3.text, /Made 2 replacements/);
      assert.match(job3.text, /1: HELLO/);
      assert.match(job3.text, /2: WORLD/);

      // Step 1d: permission rejection test on run_command
      permissionMode = 'reject';
      await answer(job3, JSON.stringify({
        type: 'tool',
        name: 'run_command',
        arguments: { CommandLine: 'echo secret', toolSummary: 'Echo test', WaitMsBeforeAsync: 5000 },
      }));
      const job4 = await takeJob();
      assert.match(job4.text, /Permission denied/);

      // Step 1e: direct Markdown final answer (no JSON wrapper needed!)
      await answer(job4, '已更新 **notes.txt** 为 `HELLO` / `WORLD`。');
      assert.equal((await turn).result.stopReason, 'end_turn');
      assert.equal(notifications.at(-1).params.update.content.text, '已更新 **notes.txt** 为 `HELLO` / `WORLD`。');
      assert.equal(await readFile(sampleFile, 'utf8'), 'HELLO\nWORLD\n');

      // Second read_file uses cached allow_always permission (no new permission prompt)
      const prevPermCount = permissionRequests.length;
      const turn2 = prompt('re-read notes.txt');
      const job5 = await takeJob();
      await answer(job5, JSON.stringify({ type: 'tool', name: 'read_file', arguments: { Path: sampleFile } }));
      const job6 = await takeJob();
      assert.match(job6.text, /1: HELLO/);
      assert.equal(permissionRequests.length, prevPermCount);
      await answer(job6, '确认完毕。');
      assert.equal((await turn2).result.stopReason, 'end_turn');

      // Cancellation & clean recovery
      await request('session/set_config_option', { sessionId, configId: 'model', value: 'gemini-auto' });
      await request('session/set_config_option', { sessionId, configId: 'mode', value: 'chat' });
      const cancelled = prompt('will cancel');
      const cancelledJob = await takeJob();
      assert.equal(cancelledJob.model, 'gemini-auto');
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

test('McpClientManager lazily connects to stdio MCP server, lists tools, and invokes calls', { timeout: 15000 }, async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 't3-link-mcp-'));
  const serverScript = resolve(dir, 'mock-mcp.mjs');
  await writeFile(serverScript, `
import { Server } from '${resolve(root, 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js')}';
import { StdioServerTransport } from '${resolve(root, 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js')}';
import { ListToolsRequestSchema, CallToolRequestSchema } from '${resolve(root, 'node_modules/@modelcontextprotocol/sdk/dist/esm/types.js')}';

const server = new Server({ name: 'mock', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{ name: 'echo_upper', description: 'Uppercase text', inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] } }],
}));
server.setRequestHandler(CallToolRequestSchema, async req => ({
  content: [{ type: 'text', text: String(req.params.arguments?.text ?? '').toUpperCase() }],
}));
await server.connect(new StdioServerTransport());
`, 'utf8');

  const manager = new McpClientManager([{ name: 'mock', command: process.execPath, args: [serverScript] }], { includeAgyConfigs: false });
  try {
    assert.deepEqual(manager.serverNames(), ['mock']);
    assert.equal(manager.clients.size, 0); // lazy until invoked

    const listed = await manager.listTools('mock');
    assert.match(listed.content[0].text, /echo_upper/);
    assert.equal(manager.clients.size, 1);

    const called = await manager.callTool('mock', 'echo_upper', { text: 'hello agy' });
    assert.equal(called.isError, undefined);
    assert.equal(called.content[0].text, 'HELLO AGY');
  } finally {
    await manager.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('two Relay instances share the same port via /ask and auto-promote when host exits', async () => {
  const host = new Relay({ token: 'shared-token', port: 0, timeoutMs: 3000 });
  await host.start();
  const peer = new Relay({ token: 'shared-token', port: host.port, timeoutMs: 3000 });
  await peer.start();
  try {
    assert.ok(peer.proxyBaseUrl, 'second relay should proxy through host');
    const url = `http://127.0.0.1:${host.port}`;
    const headers = { authorization: 'Bearer shared-token', 'content-type': 'application/json' };
    await fetch(`${url}/next`, { headers });

    const askPromise = peer.ask('sess-peer', 'ping via shared relay', new AbortController().signal, {
      model: 'gemini-4-neon', thinking: 'low', mode: 'chat',
    });
    let next;
    for (let i = 0; i < 30; i++) {
      next = await (await fetch(`${url}/next`, { headers })).json();
      if (next.job) break;
      await new Promise(r => setTimeout(r, 15));
    }
    assert.equal(next.job.sessionId, 'sess-peer');
    assert.equal(next.job.text, 'ping via shared relay');
    await fetch(`${url}/result`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: next.job.id, text: 'pong from shared relay' }),
    });
    assert.equal(await askPromise, 'pong from shared relay');

    // Host exits -> peer promotes itself on next ask
    await host.close();
    const promotedAsk = peer.ask('sess-promoted', 'after failover', new AbortController().signal, { model: 'gemini-4-neon' });
    // Extension polls the newly promoted peer on the exact same port
    let next2;
    for (let i = 0; i < 40; i++) {
      try {
        next2 = await (await fetch(`${url}/next`, { headers })).json();
        if (next2.job) break;
      } catch {}
      await new Promise(r => setTimeout(r, 25));
    }
    assert.equal(peer.proxyBaseUrl, null);
    assert.equal(next2.job.text, 'after failover');
    await fetch(`${url}/result`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id: next2.job.id, text: 'failover ok' }),
    });
    assert.equal(await promotedAsk, 'failover ok');
  } finally {
    await peer.close();
    await host.close();
  }
});
