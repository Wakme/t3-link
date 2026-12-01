import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createServer } from './runtime/server.js';
import { loadConfig } from './runtime/config.js';
import { cleanGeminiToolSchema } from './runtime/schema-clean.js';
import { shutdownHttpServer } from './runtime/server-shutdown.js';

const configDirectory = process.env.T3_LINK_CONFIG_DIR;
if (!configDirectory) throw new Error('Set T3_LINK_CONFIG_DIR to the private connector configuration directory');
const config = loadConfig({ ...process.env, DEVSPACE_CONFIG_DIR: configDirectory });
const allowed = new Set([
  'orchestrator_capabilities', 't3_project_list', 't3_thread_list', 'task_status',
  't3_worktree_list', 't3_worktree_status', 't3_preview_list', 'list_scheduled_tasks',
]);

async function withT3(action) {
  const bearer = (await readFile(join(configDirectory, 'bearer'), 'utf8')).trim();
  const client = new Client({ name: 't3-link', version: '0.1.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL('http://127.0.0.1:3773/mcp'), {
      requestInit: { headers: { Authorization: 'Bearer ' + bearer } },
    }));
    return await action(client);
  } finally {
    await client.close();
  }
}

const bridge = {
  activeSessionCount: () => 0,
  dropMcpSession() {},
  listTools: () => withT3(async client => {
    const { tools } = await client.listTools();
    return tools.filter(tool => allowed.has(tool.name)).map(tool => ({
      name: tool.name, description: tool.description, inputSchema: cleanGeminiToolSchema(tool.inputSchema),
    }));
  }),
  callTool(_session, name, args) {
    if (!allowed.has(name)) throw new Error('Tool outside this read-only connector');
    return withT3(client => client.callTool({ name, arguments: args ?? {} }));
  },
};

const { app, close } = await createServer(config, {
  bridge, name: 't3-tools', instructions: 'Query T3 Code with the available read-only tools.',
});
app.set('trust proxy', 'loopback');
const http = app.listen(config.listenPort, config.host);
process.once('SIGTERM', () => shutdownHttpServer(http, close));
