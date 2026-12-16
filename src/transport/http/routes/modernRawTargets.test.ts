import {
  MAX_RUNTIME_CATALOG_SCOPES,
  RUNTIME_CATALOG_SCOPE_TTL_MS,
} from '@src/core/capabilities/runtimeCapabilityCatalog.js';
import type { InboundConnectionConfig } from '@src/core/types/index.js';

import type { Request } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ModernRawTargets } from './modernRawTargets.js';

function request(name = 'client', sessionId?: string): Request {
  return {
    body: { params: { _meta: { 'io.modelcontextprotocol/clientInfo': { name, version: '1' } } } },
    get: (header: string) => (header === 'mcp-session-id' ? sessionId : undefined),
  } as Request;
}

const auth = { clientId: 'shared', token: 'first', grantedScopes: [], grantedTags: [] };
const alpha: InboundConnectionConfig = { rawTargetServer: 'alpha', tagFilterMode: 'simple-or', tags: ['a', 'b'] };
const beta: InboundConnectionConfig = { ...alpha, rawTargetServer: 'beta' };

afterEach(() => vi.restoreAllMocks());

describe('modern raw target continuity', () => {
  it('keeps the original target through retries but isolates authorities, clients and selectors', () => {
    const targets = new ModernRawTargets();
    targets.retain(request(), auth, alpha)();
    expect(() => targets.retain(request(), auth, { ...beta, tags: ['b', 'a'], enablePagination: true })).toThrow(
      "session target 'alpha'",
    );
    targets.retain(request(), auth, alpha)();
    targets.retain(request(), { ...auth, token: 'second' }, beta)();
    targets.retain(request(), undefined, beta)();
    targets.retain(request('other'), auth, beta)();
    targets.retain(request(), auth, { ...beta, tags: ['b'] })();
  });

  it('keys a preset by its name across definition reloads', () => {
    const targets = new ModernRawTargets();
    const preset = { tagFilterMode: 'preset' as const, presetName: 'current' };
    targets.retain(request(), undefined, { ...alpha, ...preset, tagQuery: { tag: 'a' } })();
    const changed = { ...beta, ...preset, tags: ['b'], tagQuery: { tag: 'b' } };
    expect(() => targets.retain(request(), undefined, changed)).toThrow("session target 'alpha'");
    targets.retain(request(), undefined, { ...changed, presetName: 'different' })();
  });

  it('retains explicit sessions across active exchanges and logical sessions until lifecycle cleanup', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const targets = new ModernRawTargets();
    const release = targets.retain(request('client', 'open'), auth, alpha);
    const logical = { logicalTemplateBindingId: 'template' };
    targets.retain(request(), auth, { ...alpha, ...logical })();
    now.mockReturnValue(RUNTIME_CATALOG_SCOPE_TTL_MS + 1);
    expect(() => targets.retain(request('other', 'open'), auth, beta)).toThrow("session target 'alpha'");
    expect(() => targets.retain(request(), auth, { ...beta, ...logical })).toThrow("session target 'alpha'");
    targets.retain(request('client', 'different'), auth, beta)();
    targets.forgetTemplate('template');
    targets.retain(request(), auth, { ...beta, ...logical })();
    release();
  });

  it('rejects capacity pressure without evicting a target and reclaims idle sessionless bindings', () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    const targets = new ModernRawTargets();
    for (let i = 0; i < MAX_RUNTIME_CATALOG_SCOPES; i++) targets.retain(request(String(i)), auth, alpha)();
    expect(() => targets.retain(request('extra'), auth, beta)).toThrow('capacity exceeded');
    expect(() => targets.retain(request('0'), auth, beta)).toThrow("session target 'alpha'");
    now.mockReturnValue(RUNTIME_CATALOG_SCOPE_TTL_MS);
    targets.retain(request('extra'), auth, beta)();
  });
});
