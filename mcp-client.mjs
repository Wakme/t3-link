import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { cleanGeminiToolSchema } from './runtime/schema-clean.js';

function normalizeEnvArray(env) {
  if (!env) return {};
  if (Array.isArray(env)) {
    const out = {};
    for (const item of env) {
      if (item && typeof item.name === 'string' && typeof item.value === 'string') {
        out[item.name] = item.value;
      }
    }
    return out;
  }
  if (typeof env === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  }
  return {};
}

function normalizeHeaders(headers) {
  if (!headers) return {};
  if (Array.isArray(headers)) {
    const out = {};
    for (const item of headers) {
      if (item && typeof item.name === 'string' && typeof item.value === 'string') {
        out[item.name] = item.value;
      }
    }
    return out;
  }
  if (typeof headers === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(headers)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  }
  return {};
}

function normalizeServerSpec(raw, fallbackName) {
  if (!raw || typeof raw !== 'object') return null;
  const name = typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : fallbackName;
  if (!name) return null;
  if (raw.disabled === true || raw.enabled === false) return null;
  if (typeof raw.url === 'string' && raw.url.trim()) {
    return {
      name,
      transport: 'http',
      url: raw.url.trim(),
      headers: normalizeHeaders(raw.headers),
    };
  }
  if (typeof raw.command === 'string' && raw.command.trim()) {
    return {
      name,
      transport: 'stdio',
      command: raw.command.trim(),
      args: Array.isArray(raw.args) ? raw.args.map(String) : [],
      env: normalizeEnvArray(raw.env),
    };
  }
  return null;
}

export function discoverAgyMcpConfigs(home = homedir()) {
  const found = [];
  const candidates = [join(home, '.gemini', 'config', 'mcp_config.json')];
  const agyBase = join(home, '.t3', 'userdata', 'providers', 'antigravity');
  if (existsSync(agyBase)) {
    try {
      for (const entry of readdirSync(agyBase).sort()) {
        candidates.push(join(agyBase, entry, 'config', 'mcp_config.json'));
      }
    } catch {
      // ignore
    }
  }
  const seen = new Set();
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'));
      const map = parsed?.mcpServers;
      if (!map || typeof map !== 'object') continue;
      for (const [name, cfg] of Object.entries(map)) {
        if (seen.has(name)) continue;
        const spec = normalizeServerSpec(cfg, name);
        if (spec) {
          seen.add(name);
          found.push(spec);
        }
      }
    } catch {
      // ignore malformed config
    }
  }
  return found;
}

export class McpClientManager {
  constructor(sessionServers = [], { includeAgyConfigs = true, home = homedir() } = {}) {
    this.specs = new Map();
    for (const raw of Array.isArray(sessionServers) ? sessionServers : []) {
      const spec = normalizeServerSpec(raw);
      if (spec && !this.specs.has(spec.name)) this.specs.set(spec.name, spec);
    }
    if (includeAgyConfigs) {
      for (const spec of discoverAgyMcpConfigs(home)) {
        if (!this.specs.has(spec.name)) this.specs.set(spec.name, spec);
      }
    }
    this.clients = new Map();
    this.connecting = new Map();
  }

  serverNames() {
    return [...this.specs.keys()];
  }

  hasServers() {
    return this.specs.size > 0;
  }

  async getClient(serverName) {
    const existing = this.clients.get(serverName);
    if (existing) return existing;
    const inflight = this.connecting.get(serverName);
    if (inflight) return inflight;
    const spec = this.specs.get(serverName);
    if (!spec) {
      const avail = this.serverNames().join(', ') || 'none';
      throw new Error(`Unknown MCP server "${serverName}". Available servers: ${avail}`);
    }
    const promise = (async () => {
      const client = new Client({ name: 't3-link', version: '0.3.0' });
      const transport = spec.transport === 'http'
        ? new StreamableHTTPClientTransport(new URL(spec.url), {
            requestInit: { headers: spec.headers },
          })
        : new StdioClientTransport({
            command: spec.command,
            args: spec.args,
            env: { ...process.env, ...spec.env },
            stderr: 'pipe',
          });
      await client.connect(transport);
      this.clients.set(serverName, client);
      return client;
    })();
    this.connecting.set(serverName, promise);
    try {
      return await promise;
    } finally {
      this.connecting.delete(serverName);
    }
  }

  async listTools(serverName) {
    const targets = serverName ? [serverName] : this.serverNames();
    if (targets.length === 0) {
      return { content: [{ type: 'text', text: 'No MCP servers are configured for this session.' }] };
    }
    const output = {};
    for (const name of targets) {
      try {
        const client = await this.getClient(name);
        const { tools } = await client.listTools();
        output[name] = tools.map(tool => ({
          name: tool.name,
          description: tool.description ?? '',
          inputSchema: cleanGeminiToolSchema(tool.inputSchema ?? { type: 'object' }),
        }));
      } catch (err) {
        output[name] = { error: err instanceof Error ? err.message : String(err) };
      }
    }
    return { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }] };
  }

  async callTool(serverName, toolName, args = {}) {
    if (typeof serverName !== 'string' || !serverName.trim()) {
      return { isError: true, content: [{ type: 'text', text: 'mcp_call requires a non-empty server name.' }] };
    }
    if (typeof toolName !== 'string' || !toolName.trim()) {
      return { isError: true, content: [{ type: 'text', text: 'mcp_call requires a non-empty tool name.' }] };
    }
    try {
      const client = await this.getClient(serverName.trim());
      const res = await client.callTool({ name: toolName.trim(), arguments: args ?? {} });
      const content = Array.isArray(res?.content) && res.content.length > 0
        ? res.content
        : [{ type: 'text', text: JSON.stringify(res ?? {}) }];
      return res?.isError ? { isError: true, content } : { content };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `MCP tool call failed (${serverName}/${toolName}): ${err instanceof Error ? err.message : String(err)}` }],
      };
    }
  }

  async close() {
    const closing = [];
    for (const client of this.clients.values()) {
      closing.push(client.close().catch(() => {}));
    }
    this.clients.clear();
    this.connecting.clear();
    await Promise.all(closing);
  }
}

export function mcpMetaToolDefinitions(serverNames) {
  if (!serverNames || serverNames.length === 0) return [];
  const serverHint = `Available MCP servers: ${serverNames.join(', ')}.`;
  return [
    {
      name: 'mcp_list_tools',
      description: `List tools and input schemas exposed by configured local MCP servers. ${serverHint}`,
      inputSchema: {
        type: 'object',
        properties: {
          server: {
            type: 'string',
            description: 'Optional MCP server name to inspect. Omit to list tools from all configured MCP servers.',
          },
        },
      },
    },
    {
      name: 'mcp_call',
      description: `Call a tool on a configured local MCP server (inspect schemas with mcp_list_tools first). ${serverHint}`,
      inputSchema: {
        type: 'object',
        properties: {
          server: { type: 'string', description: 'MCP server name.' },
          name: { type: 'string', description: 'Tool name on that MCP server.' },
          arguments: { type: 'object', description: 'JSON object arguments for the MCP tool.' },
        },
        required: ['server', 'name'],
      },
    },
  ];
}
