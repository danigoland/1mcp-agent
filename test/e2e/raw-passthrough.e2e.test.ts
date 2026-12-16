import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernHttpTransport,
} from '@modelcontextprotocol/client';
import { McpTestClient, TestProcessManager } from '@test/e2e/utils/index.js';

import fs from 'node:fs/promises';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { ResourceListChangedNotificationSchema, ResourceUpdatedNotificationSchema } from '@src/sdk/legacy/types.js';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestProcessEnvironment } from '../../scripts/test-process-environment.mjs';

const supportsLoopbackListen = await canBindLoopback();
const describeHttpE2E = supportsLoopbackListen ? describe : describe.skip;

const FIXTURE_PATH = path.resolve(process.cwd(), 'test/e2e/fixtures/raw-passthrough-server.mjs');
const LONG_TOOL_NAME = 'very_long_upstream_tool_name_that_exceeds_sixty_four_chars_raw_mode';

describeHttpE2E('Single-server ?raw=1 passthrough E2E', () => {
  let configDir: string;
  let configPath: string;
  let processManager: TestProcessManager;
  const clients: McpTestClient[] = [];
  const modernClients: ModernClient[] = [];

  beforeEach(async () => {
    configDir = await fs.mkdtemp(path.join(os.tmpdir(), '1mcp-raw-passthrough-e2e-'));
    configPath = path.join(configDir, 'mcp.json');
    processManager = new TestProcessManager();
  });

  afterEach(async () => {
    await Promise.allSettled([
      ...clients.map((client) => client.disconnect()),
      ...modernClients.map((client) => client.close()),
    ]);
    clients.length = 0;
    modernClients.length = 0;
    await processManager.cleanup();
    await fs.rm(configDir, { recursive: true, force: true });
  });

  function writeConfig(mcpServers: Record<string, unknown>) {
    return fs.writeFile(configPath, JSON.stringify({ mcpServers }, null, 2), 'utf8');
  }

  function writePreset(tags: string[]) {
    return fs.writeFile(
      path.join(configDir, 'presets.json'),
      JSON.stringify({
        presets: { single: { strategy: 'or', tagQuery: { tags: { $in: tags } } } },
      }),
      'utf8',
    );
  }

  function serverDef(id: string, tags: string[], extra: Record<string, unknown> = {}) {
    return {
      type: 'stdio',
      command: process.execPath,
      args: [FIXTURE_PATH, id],
      tags,
      ...extra,
    };
  }

  async function startServe(extraArgs: string[] = []): Promise<{ port: number; stdout: () => string }> {
    const port = await getAvailablePort();
    const procId = `1mcp-raw-${port}`;
    const baseEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key, value]) => !key.startsWith('ONE_MCP_') && value !== undefined),
    ) as Record<string, string>;
    const env = createTestProcessEnvironment({ ONE_MCP_CONFIG_DIR: configDir }, baseEnv);
    await processManager.startProcess(procId, {
      command: process.execPath,
      args: [
        path.resolve(process.cwd(), 'build/index.js'),
        'serve',
        '--transport',
        'http',
        '--port',
        String(port),
        '--config',
        configPath,
        '--config-dir',
        configDir,
        '--log-level',
        'info',
        ...extraArgs,
      ],
      cwd: process.cwd(),
      env,
    });
    await waitForReady(`http://127.0.0.1:${port}/health/ready`);
    return { port, stdout: () => processManager.getOutputTail(procId) };
  }

  async function connectLegacyHttp(url: string): Promise<McpTestClient> {
    const client = new McpTestClient({
      transport: 'streamable-http',
      streamableHttpConfig: { url },
    });
    clients.push(client);
    await client.connect();
    return client;
  }

  async function connectModernHttp(url: string, name: string): Promise<ModernClient> {
    const client = new ModernClient(
      { name, version: '1.0.0' },
      { versionNegotiation: { mode: { pin: '2026-07-28' } } },
    );
    modernClients.push(client);
    await client.connect(new ModernHttpTransport(new URL(url)));
    return client;
  }

  it('serves unprefixed capabilities on raw=1 while keeping default multi-server routing prefixed and enforcing fail-closed guards', async () => {
    await writeConfig({
      alpha: serverDef('alpha', ['alpha'], { disabledTools: ['blocked_tool'] }),
      beta: serverDef('beta', ['beta']),
    });
    const { port, stdout } = await startServe(['--no-enable-config-reload', '--enable-client-notifications']);
    expect(stdout()).toContain('Single-server raw passthrough (?raw=1) enabled');

    // 1. Single-server raw=1 parity (Streamable HTTP)
    const rawClient = await connectLegacyHttp(`http://127.0.0.1:${port}/mcp?tags=alpha&raw=1`);
    const rawTools = await rawClient.listTools();
    const rawToolNames = rawTools.tools.map((tool) => tool.name);
    expect(rawToolNames).toContain('echo');
    expect(rawToolNames).toContain(LONG_TOOL_NAME);
    expect(rawToolNames).not.toContain('alpha_1mcp_echo');
    expect(rawToolNames).not.toContain('blocked_tool');
    expect(rawToolNames.some((name) => name.includes('_1mcp_'))).toBe(false);

    const echoMeta = rawTools.tools.find((tool) => tool.name === 'echo')?._meta;
    expect(echoMeta).toMatchObject({
      'app.1mcp/route': { kind: 'tools', server: 'alpha', upstreamIdentity: 'echo' },
    });
    expect(rawTools.tools.find((tool) => tool.name === 'claimed_route')).toMatchObject({
      description: 'Tool with upstream route metadata',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: true },
      _meta: {
        'app.1mcp/route': { kind: 'tools', server: 'beta', upstreamIdentity: 'echo' },
        'fixture.example/note': 'upstream',
      },
    });
    const claimedRouteCall = await rawClient.callTool('claimed_route', {});
    expect(JSON.parse((claimedRouteCall.content[0] as { text: string }).text)).toEqual({
      server: 'alpha',
      tool: 'claimed_route',
    });

    const rawCall = await rawClient.callTool('echo', { message: 'hello-raw' });
    expect(rawCall.isError).not.toBe(true);
    expect(JSON.parse((rawCall.content[0] as { text: string }).text)).toEqual({
      server: 'alpha',
      echoed: { message: 'hello-raw' },
    });

    const longCall = await rawClient.callTool(LONG_TOOL_NAME, {});
    expect(longCall.isError).not.toBe(true);
    expect(JSON.parse((longCall.content[0] as { text: string }).text)).toEqual({
      server: 'alpha',
      tool: LONG_TOOL_NAME,
    });

    // Must NOT magically strip prefix if client mistakenly sends alpha_1mcp_echo
    await expect(rawClient.callTool('alpha_1mcp_echo', { message: 'bad' })).rejects.toThrow(
      /Error calling tool|Unknown tool|-32603/i,
    );

    // Disabled tool must stay blocked in raw=1 mode
    const blockedCall = await rawClient.callTool('blocked_tool', {});
    expect(blockedCall.isError).toBe(true);
    expect((blockedCall.content[0] as { text: string }).text).toContain('disabled');

    // Prompts
    const prompts = await rawClient.getClient().listPrompts();
    expect(prompts.prompts.map((p) => p.name)).toEqual(['summarize']);
    const promptResult = await rawClient.getClient().getPrompt({
      name: 'summarize',
      arguments: { topic: 'mcp' },
    });
    expect(promptResult.messages[0].content).toEqual({ type: 'text', text: 'alpha:summarize:mcp' });

    // Resources & templates
    const resources = await rawClient.listResources();
    expect(resources.resources.map((r) => r.uri)).toEqual(['memo://test']);
    const readStatic = await rawClient.getClient().readResource({ uri: 'memo://test' });
    expect(readStatic.contents).toEqual([{ uri: 'memo://test', mimeType: 'text/plain', text: 'alpha:memo-test' }]);

    const templates = await rawClient.getClient().listResourceTemplates();
    expect(templates.resourceTemplates.map((t) => t.uriTemplate)).toEqual(['memo://items/{id}']);
    const readTemplated = await rawClient.getClient().readResource({ uri: 'memo://items/42' });
    expect(readTemplated.contents).toEqual([{ uri: 'memo://items/42', mimeType: 'text/plain', text: 'alpha:item:42' }]);

    const resourceUpdates: string[] = [];
    const resourceListChanges = vi.fn();
    const rawPeer = rawClient.getClient();
    rawPeer.setNotificationHandler(ResourceUpdatedNotificationSchema, ({ params: { uri } }) => {
      resourceUpdates.push(uri);
    });
    rawPeer.setNotificationHandler(ResourceListChangedNotificationSchema, resourceListChanges);
    const emitResourceNotifications = async () => {
      const result = await rawClient.callTool('echo', { message: 'emit resource notifications' });
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    await rawPeer.subscribeResource({ uri: 'memo://test' });
    expect(await emitResourceNotifications()).toEqual({ server: 'alpha', subscribed: true });
    await vi.waitFor(() => {
      expect(resourceUpdates).toEqual(['memo://test']);
      expect(resourceListChanges).toHaveBeenCalledTimes(1);
    });
    await rawPeer.unsubscribeResource({ uri: 'memo://test' });
    expect(await emitResourceNotifications()).toEqual({ server: 'alpha', subscribed: false });
    await vi.waitFor(() => expect(resourceListChanges).toHaveBeenCalledTimes(2));
    expect(resourceUpdates).toEqual(['memo://test']);

    // Completions
    const promptComp = await rawClient.getClient().complete({
      ref: { type: 'ref/prompt', name: 'summarize' },
      argument: { name: 'topic', value: 'raw' },
    });
    expect(promptComp.completion.values).toEqual(['alpha-raw-prompt-completion']);

    const resourceComp = await rawClient.getClient().complete({
      ref: { type: 'ref/resource', uri: 'memo://items/{id}' },
      argument: { name: 'id', value: '7' },
    });
    expect(resourceComp.completion.values).toEqual(['alpha-7-resource-completion']);

    // Pagination in raw=1 mode does not leak _1mcp_ names
    const paginatedRaw = await connectLegacyHttp(`http://127.0.0.1:${port}/mcp?tags=alpha&raw=1&pagination=true`);
    const pagedTools = await paginatedRaw.listTools();
    expect(pagedTools.tools.map((tool) => tool.name)).toEqual(['claimed_route', 'echo']);
    expect(pagedTools.nextCursor).toEqual(expect.any(String));
    expect(pagedTools.nextCursor).not.toContain('_1mcp_');
    const nextPage = await paginatedRaw.getClient().listTools({ cursor: pagedTools.nextCursor });
    expect(nextPage.tools.map((tool) => tool.name)).toEqual([LONG_TOOL_NAME]);
    expect(nextPage.nextCursor).toBeUndefined();

    // 2. Modern HTTP (2026-07-28) single-server raw=1 parity
    const modernClient = await connectModernHttp(`http://127.0.0.1:${port}/mcp?tags=alpha&raw=1`, 'modern-raw-client');

    const modernTools = await modernClient.listTools();
    expect(modernTools.tools.map((t) => t.name)).toContain('echo');
    expect(modernTools.tools.some((t) => t.name.includes('_1mcp_'))).toBe(false);
    expect(modernTools.tools.find((tool) => tool.name === 'claimed_route')?._meta).toMatchObject({
      'app.1mcp/route': { kind: 'tools', server: 'beta', upstreamIdentity: 'echo' },
    });
    const modernCall = await modernClient.callTool({ name: 'echo', arguments: { message: 'modern-raw' } });
    expect(JSON.parse((modernCall.content[0] as { text: string }).text)).toEqual({
      server: 'alpha',
      echoed: { message: 'modern-raw' },
    });

    // 3. Concurrent default multi-server parity on the same 1mcp serve instance
    const multiClient = await connectLegacyHttp(`http://127.0.0.1:${port}/mcp?tags=alpha,beta`);
    const multiTools = await multiClient.listTools();
    const multiNames = multiTools.tools.map((tool) => tool.name);
    expect(multiNames).toContain('alpha_1mcp_echo');
    expect(multiNames).toContain('beta_1mcp_echo');
    expect(multiNames).not.toContain('alpha_1mcp_claimed_route');

    const alphaCall = await multiClient.callTool('alpha_1mcp_echo', { message: 'multi-a' });
    const betaCall = await multiClient.callTool('beta_1mcp_echo', { message: 'multi-b' });
    expect(JSON.parse((alphaCall.content[0] as { text: string }).text).server).toBe('alpha');
    expect(JSON.parse((betaCall.content[0] as { text: string }).text).server).toBe('beta');

    // 4. Fail-closed HTTP 400 guards (Streamable HTTP, Modern HTTP, Legacy SSE)
    const initPayload = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'probe', version: '1.0.0' },
      },
    };
    for (const [query, expectedSnippet] of [
      ['tags=alpha,beta&raw=1', 'matched 2 (alpha, beta)'],
      ['tags=nonexistent&raw=1', 'matched 0'],
      ['tags=alpha&raw=maybe', 'Invalid raw query parameter'],
    ] as const) {
      const legacyRes = await fetch(`http://127.0.0.1:${port}/mcp?${query}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify(initPayload),
      });
      expect(legacyRes.status).toBe(400);
      expect(await legacyRes.text()).toContain(expectedSnippet);

      const modernRes = await fetch(`http://127.0.0.1:${port}/mcp?${query}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': '2026-07-28',
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: {} } }),
      });
      expect(modernRes.status).toBe(400);
      const modernBody = (await modernRes.json()) as { error?: { code?: number; message?: string } };
      expect(modernBody.error?.code).toBe(-32602);
      expect(modernBody.error?.message).toContain(expectedSnippet);

      if (query === 'tags=alpha,beta&raw=1') {
        const invalidModern = new ModernClient(
          { name: 'modern-fail-probe', version: '1.0.0' },
          { versionNegotiation: { mode: { pin: '2026-07-28' } } },
        );
        try {
          await invalidModern.connect(new ModernHttpTransport(new URL(`http://127.0.0.1:${port}/mcp?${query}`)));
          throw new Error('Expected ModernClient.connect to fail closed');
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          expect(msg).not.toContain('HTTP 500');
        } finally {
          await invalidModern.close().catch(() => undefined);
        }
      }

      const sseRes = await fetch(`http://127.0.0.1:${port}/sse?${query}`);
      expect(sseRes.status).toBe(400);
      expect(await sseRes.text()).toContain(expectedSnippet);
    }

    // 5. Legacy SSE single-server raw=1 parity
    const sseClient = new McpTestClient({
      transport: 'sse',
      sseConfig: { url: `http://127.0.0.1:${port}/sse?tags=alpha&raw=1` },
    });
    await sseClient.connect();
    clients.push(sseClient);
    const sseTools = await sseClient.listTools();
    expect(sseTools.tools.map((t) => t.name)).toContain('echo');
    expect(sseTools.tools.some((t) => t.name.includes('_1mcp_'))).toBe(false);
    const sseCall = await sseClient.callTool('echo', { message: 'via-sse' });
    expect(JSON.parse((sseCall.content[0] as { text: string }).text)).toEqual({
      server: 'alpha',
      echoed: { message: 'via-sse' },
    });
  }, 30_000);

  it('fails closed when combined with --enable-lazy-loading', async () => {
    await writeConfig({
      alpha: serverDef('alpha', ['alpha']),
    });
    const { port } = await startServe(['--no-enable-config-reload', '--enable-lazy-loading']);

    const res = await fetch(`http://127.0.0.1:${port}/mcp?tags=alpha&raw=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'lazy-probe', version: '1.0.0' },
        },
      }),
    });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('lazy meta-tools');
  }, 20_000);

  it('requires authentication before exposing raw capabilities on an authenticated listener', async () => {
    await writeConfig({ alpha: serverDef('alpha', ['alpha']) });
    const { port } = await startServe(['--enable-auth']);
    const url = `http://127.0.0.1:${port}/mcp?tags=alpha&raw=1`;
    await expect(connectLegacyHttp(url)).rejects.toMatchObject({ code: 401 });
    await expect(connectModernHttp(url, 'unauthenticated-raw-client')).rejects.toThrow(
      /401|unauthorized|missing authorization header/i,
    );
  }, 20_000);

  it('fails closed mid-session when dynamic config reload makes raw=1 match 2+ servers', async () => {
    await writeConfig({
      alpha: serverDef('alpha', ['alpha']),
      beta: serverDef('beta', ['beta']),
    });
    const { port } = await startServe(['--enable-config-reload']);

    const rawClient = await connectLegacyHttp(`http://127.0.0.1:${port}/mcp?tags=alpha&raw=1`);
    expect((await rawClient.listTools()).tools.map((t) => t.name)).toContain('echo');

    // Update mcp.json so beta also matches ?tags=alpha
    await writeConfig({
      alpha: serverDef('alpha', ['alpha']),
      beta: serverDef('beta', ['alpha', 'beta']),
    });

    await vi.waitFor(
      async () => {
        await expect(rawClient.listTools()).rejects.toThrow(/matched 2 \(alpha, beta\)/);
      },
      { timeout: 15_000, interval: 200 },
    );
  }, 30_000);

  it('rechecks an open raw session against the current named preset', async () => {
    await writeConfig({ alpha: serverDef('alpha', ['alpha']), beta: serverDef('beta', ['beta']) });
    await writePreset(['alpha']);
    const { port } = await startServe();
    const url = `http://127.0.0.1:${port}/mcp?preset=single&raw=1`;
    const rawClient = await connectLegacyHttp(url);
    const call = await rawClient.callTool('echo', { message: 'before preset reload' });
    expect(JSON.parse((call.content[0] as { text: string }).text).server).toBe('alpha');

    await writePreset(['alpha', 'beta']);
    await vi.waitFor(
      async () => {
        await expect(rawClient.listTools()).rejects.toThrow(/matched 2 \(alpha, beta\)/);
      },
      { timeout: 15_000, interval: 200 },
    );

    await writePreset(['nonexistent']);
    await vi.waitFor(
      async () => {
        await expect(rawClient.listTools()).rejects.toThrow(/matched 0/);
      },
      { timeout: 15_000, interval: 200 },
    );
  }, 40_000);

  it('rejects a different sole target for open raw clients and lets new clients bind it', async () => {
    await writeConfig({ alpha: serverDef('alpha', ['selected']), beta: serverDef('beta', ['beta']) });
    const { port } = await startServe(['--enable-config-reload']);
    const url = `http://127.0.0.1:${port}/mcp?tags=selected&raw=true`;
    const existingLegacy = await connectLegacyHttp(url);
    const existingModern = await connectModernHttp(url, 'modern-before-target-switch');
    const payload = { message: 'before target switch' };
    const legacyCall = await existingLegacy.callTool('echo', payload);
    const modernCall = await existingModern.callTool({ name: 'echo', arguments: payload });
    for (const result of [legacyCall, modernCall]) {
      expect(JSON.parse((result.content[0] as { text: string }).text).server).toBe('alpha');
    }

    await writeConfig({ alpha: serverDef('alpha', ['alpha']), beta: serverDef('beta', ['selected']) });
    const switched = /target 'alpha' is no longer the sole matching upstream server; matched 1 \(beta\)/;
    await vi.waitFor(
      async () => {
        await expect(existingLegacy.listTools()).rejects.toThrow(switched);
        await expect(existingModern.listTools()).rejects.toThrow(switched);
      },
      { timeout: 15_000, interval: 200 },
    );
    await expect(existingLegacy.callTool('echo', payload)).rejects.toThrow(switched);
    await expect(existingModern.callTool({ name: 'echo', arguments: payload })).rejects.toThrow(switched);
    await expect(existingLegacy.getClient().unsubscribeResource({ uri: 'memo://test' })).rejects.toThrow(switched);

    const newLegacy = await connectLegacyHttp(url);
    const newModern = await connectModernHttp(url, 'modern-after-target-switch');
    const newLegacyCall = await newLegacy.callTool('echo', payload);
    const newModernCall = await newModern.callTool({ name: 'echo', arguments: payload });
    for (const result of [newLegacyCall, newModernCall]) {
      expect(JSON.parse((result.content[0] as { text: string }).text).server).toBe('beta');
    }
  }, 30_000);
});

async function waitForReady(url: string): Promise<void> {
  const deadline = Date.now() + 15_000;
  let lastError = 'server did not respond';

  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }

  throw new Error(`Timed out waiting for ${url}: ${lastError}`);
}

async function canBindLoopback(): Promise<boolean> {
  return await new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(0, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

async function getAvailablePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('Failed to resolve ephemeral port')));
        return;
      }
      const port = address.port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });
}
