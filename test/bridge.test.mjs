import { test } from 'node:test';
import assert from 'node:assert/strict';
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

const root = fileURLToPath(new URL('../', import.meta.url));
test('protocol rejects ambiguous output instead of executing inferred commands', () => {
  assert.deepEqual(parseAnswer('```json\n{"type":"final","text":"ready"}\n```'), { type: 'final', text: 'ready' });
  assert.throws(() => parseAnswer('Please execute rm -rf /'));
  assert.throws(() => parseAnswer('{"type":"tool","name":"run_command","arguments":[]}'));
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
test('relay authenticates, rejects website origins and removes cancelled jobs', async () => {
  const relay = new Relay({ token: 'test-token', port: 0, timeoutMs: 1000 });
  await relay.start();
  try {
    const url = `http://127.0.0.1:${relay.port}`;
    assert.equal((await fetch(url + '/next')).status, 401);
    assert.equal((await fetch(url + '/next', { headers: { origin: 'https://evil.example', authorization: 'Bearer test-token' } })).status, 403);
    const headers = { authorization: 'Bearer test-token' };
    await fetch(url + '/next', { headers });
    const controller = new AbortController();
    const promise = relay.ask('session', 'hello', controller.signal);
    const next = await (await fetch(url + '/next', { headers })).json();
    assert.equal(next.job.text, 'hello');
    controller.abort(new Error('cancel'));
    await assert.rejects(promise, /cancel/);
    const cancelled = await (await fetch(url + '/next', { headers })).json();
    assert.deepEqual(cancelled.cancelled, [next.job.id]);
    assert.equal(relay.jobs.size, 0);
  } finally { await relay.close(); }
});

test('real ACP subprocess: initialize, offline failure, approved tool, rejection and cancellation', { timeout: 20000 }, async () => {
  const cwd = await mkdtemp(resolve(tmpdir(), 'gemini-acp-test-'));
  const child = spawn(process.execPath, [resolve(root, 'bridge.mjs')], { env: { ...process.env, GEMINI_BRIDGE_PORT: '0' }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  const ready = new Promise((resolve, reject) => {
    child.stderr.on('data', data => { stderr += data; const match = stderr.match(/listening on 127\.0\.0\.1:(\d+)/); if (match) resolve(Number(match[1])); });
    child.once('exit', code => reject(new Error(`ACP exited ${code}: ${stderr}`)));
  });
  let id = 0; const pending = new Map(); const notifications = []; let allow = true;
  createInterface({ input: child.stdout }).on('line', line => {
    const packet = JSON.parse(line);
    if (packet.method === 'session/request_permission') {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: packet.id, result: { outcome: { outcome: 'selected', optionId: allow ? 'allow' : 'reject' } } }) + '\n');
    } else if (packet.method) notifications.push(packet);
    else { const done = pending.get(packet.id); pending.delete(packet.id); done?.(packet); }
  });
  function request(method, params = {}) {
    const next = ++id;
    return new Promise(resolve => { pending.set(next, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: next, method, params }) + '\n'); });
  }
  try {
    const port = await ready;
    const token = (await readFile(resolve(root, '.local/pairing-token'), 'utf8')).trim();
    const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
    const next = async () => (await (await fetch(`http://127.0.0.1:${port}/next`, { headers })).json());
    const takeJob = async () => {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const data = await next(); if (data.job) return data.job;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('No relay job received');
    };
    const answer = (job, data) => fetch(`http://127.0.0.1:${port}/result`, { method: 'POST', headers, body: JSON.stringify({ id: job.id, text: JSON.stringify(data) }) });
    assert.equal((await request('initialize', { protocolVersion: 1 })).result.protocolVersion, 1);
    const sessionId = (await request('session/new', { cwd, mcpServers: [] })).result.sessionId;
    const prompt = () => request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'read the sample file' }] });
    await prompt();
    assert.match(notifications.at(-1).params.update.content.text, /offline/);
    await next();
    const sample = resolve(cwd, 'sample.txt');
    const approved = prompt();
    await answer(await takeJob(), { type: 'tool', name: 'write_file', arguments: { Path: sample, Content: 'verified', Overwrite: true } });
    const resultJob = await takeJob();
    assert.match(resultJob.text, /Local tool result/);
    assert.equal(await readFile(sample, 'utf8'), 'verified');
    await answer(resultJob, { type: 'final', text: 'done' });
    assert.equal((await approved).result.stopReason, 'end_turn');
    allow = false;
    const denied = prompt();
    await answer(await takeJob(), { type: 'tool', name: 'write_file', arguments: { Path: sample, Content: 'should not appear', Overwrite: true } });
    const deniedJob = await takeJob();
    assert.match(deniedJob.text, /Permission denied/);
    assert.equal(await readFile(sample, 'utf8'), 'verified');
    await answer(deniedJob, { type: 'final', text: 'denied' }); await denied;
    const cancelled = prompt(); await takeJob();
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } }) + '\n');
    assert.equal((await cancelled).result.stopReason, 'cancelled');
    const resumed = prompt();
    await answer(await takeJob(), { type: 'final', text: 'continued after cancellation' });
    assert.equal((await resumed).result.stopReason, 'end_turn');
  } finally {
    const exited = once(child, 'exit'); child.stdin.end(); await exited;
    await rm(cwd, { recursive: true, force: true });
  }
});
