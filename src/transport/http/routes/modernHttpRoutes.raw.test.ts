import { createMockOutboundConnection } from '@test/unit-utils/MockFactories.js';

import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as requestHandlers from '@src/core/protocol/requestHandlerUtils.js';
import { SDKOAuthServerProvider } from '@src/auth/sdkOAuthServerProvider.js';
import { AgentConfigManager } from '@src/core/server/agentConfig.js';
import { createScopeAuthMiddleware } from '@src/transport/http/middlewares/scopeAuthMiddleware.js';

import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { expect, it, vi } from 'vitest';

import { setupModernHttpRoutes } from './modernHttpRoutes.js';

function backend(name: string) {
  return createMockOutboundConnection({ name, tags: ['allowed'] });
}

async function startRawRoute(middlewares: RequestHandler[] = []) {
  const clients = new Map([['alpha', backend('alpha')]]);
  const filter = vi
    .spyOn(requestHandlers, 'filterConnectionsForSession')
    .mockImplementation((connections) => connections);
  const createBridge = vi.fn();
  const app = express();
  app.use(express.json());
  setupModernHttpRoutes(
    app,
    { getClients: () => clients, registerCleanup: vi.fn() } as never,
    middlewares,
    createBridge,
    { allowsHost: () => true, allowsOrigin: () => true },
  );
  const listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  return {
    clients,
    createBridge,
    post(method: string, name = 'original', token?: string) {
      const operation = request(listener)
        .post('/mcp?raw=1')
        .set('MCP-Protocol-Version', '2026-07-28')
        .set('Mcp-Method', method);
      if (token) operation.set('Authorization', `Bearer ${token}`);
      const params = {
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name, version: '1' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      };
      if (method === 'tools/call') {
        operation.set('Mcp-Name', 'echo');
        Object.assign(params, { name: 'echo', arguments: {} });
      }
      return operation.send({ jsonrpc: '2.0', id: 1, method, params });
    },
    async close() {
      filter.mockRestore();
      listener.closeAllConnections();
      await new Promise<void>((resolve, reject) => listener.close((error) => (error ? reject(error) : resolve())));
    },
  };
}

it('pins raw discovery across HTTP exchanges, rejecting rediscovery and calls after a sole-target swap', async () => {
  const { clients, post, createBridge, close } = await startRawRoute();
  try {
    await post('server/discover').expect(200);
    clients.set('beta', backend('beta'));
    expect((await post('tools/list').expect(400)).body.error.message).toContain('matched 2');
    clients.clear();
    expect((await post('tools/list').expect(400)).body.error.message).toContain('matched 0');
    clients.set('beta', backend('beta'));
    for (const method of ['server/discover', 'tools/list', 'tools/call']) {
      const response = await post(method).expect(400);
      expect(response.body.error).toEqual({ code: -32602, message: expect.stringContaining("session target 'alpha'") });
    }
    await post('server/discover', 'fresh').expect(200);
    expect(createBridge).not.toHaveBeenCalled();
  } finally {
    await close();
  }
});

it('rejects a sole-target swap after OAuth refresh and isolates an independent authorization', async () => {
  const directory = await mkdtemp(join(tmpdir(), '1mcp-raw-refresh-'));
  const config = AgentConfigManager.getInstance();
  const features = config.get('features');
  config.updateConfig({ features: { ...features, auth: true, scopeValidation: true } });
  const provider = new SDKOAuthServerProvider(directory, 'raw-refresh-test');
  const route = await startRawRoute([createScopeAuthMiddleware(provider)]);
  const client = {
    client_id: 'raw-refresh-client',
    redirect_uris: ['http://127.0.0.1/callback'],
    grant_types: ['authorization_code', 'refresh_token'],
  };
  const redirectUri = client.redirect_uris[0];
  const resource = new URL(config.getUrl());
  const scopes = ['tag:allowed', 'tag:unused'];
  const exchange = (grantedScopes = scopes) => {
    const code = provider.oauthStorage.authCodeRepository.create(
      client.client_id,
      redirectUri,
      resource.href,
      grantedScopes,
      60_000,
      'challenge',
    );
    return provider.exchangeAuthorizationCode(client, code, undefined, redirectUri, resource);
  };
  try {
    const initial = await exchange();
    const discovery = await route.post('server/discover', 'same-client', initial.access_token);
    expect(discovery.status, JSON.stringify(discovery.body)).toBe(200);
    route.clients.clear();
    route.clients.set('beta', backend('beta'));

    const rotated = await provider.exchangeRefreshToken(client, initial.refresh_token!, ['tag:allowed'], resource);
    expect(rotated.access_token).not.toBe(initial.access_token);
    for (const method of ['server/discover', 'tools/list', 'tools/call']) {
      const response = await route.post(method, 'same-client', rotated.access_token).expect(400);
      expect(response.body.error).toEqual({
        code: -32602,
        message: expect.stringContaining("session target 'alpha'"),
      });
    }
    const separateGrant = await exchange(['tag:allowed']);
    await route.post('server/discover', 'same-client', separateGrant.access_token).expect(200);
    expect(route.createBridge).not.toHaveBeenCalled();
  } finally {
    await route.close();
    provider.shutdown();
    config.updateConfig({ features });
    await rm(directory, { recursive: true, force: true });
  }
});
