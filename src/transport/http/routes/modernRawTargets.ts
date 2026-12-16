import { createHash } from 'node:crypto';

import {
  MAX_RUNTIME_CATALOG_SCOPES,
  RUNTIME_CATALOG_SCOPE_TTL_MS,
} from '@src/core/capabilities/runtimeCapabilityCatalog.js';
import { resolveRawPassthroughTarget } from '@src/core/passthrough/rawPassthrough.js';
import type { InboundConnectionConfig } from '@src/core/types/index.js';
import { ownData } from '@src/observability/privacy/fields.js';
import { type AuthInfo, getAuthRefreshFamilyId } from '@src/transport/http/middlewares/scopeAuthMiddleware.js';

import type { Request } from 'express';

function selector(config: InboundConnectionConfig) {
  switch (config.tagFilterMode) {
    case 'preset':
      // The definition and its extracted tags can change on reload.
      return ['preset', config.presetName];
    case 'advanced':
      return ['advanced', config.tagExpression];
    case 'simple-or':
      return ['tags', [...new Set(config.tags)].sort()];
    default:
      return ['none'];
  }
}

function scopeKey(req: Request, auth: AuthInfo | undefined, config: InboundConnectionConfig): string {
  // Modern discovery issues no transport session. Client info is a continuity hint
  // shared by indistinguishable callers, never an access grant or an assertion of ownership.
  const client = ownData(ownData(ownData(req.body, 'params'), '_meta'), 'io.modelcontextprotocol/clientInfo');
  let scope: unknown[] = ['client', ownData(client, 'name'), ownData(client, 'version'), selector(config)];
  if (config.logicalTemplateBindingId) scope = ['template', config.logicalTemplateBindingId];
  else if (req.get('mcp-session-id')) scope = ['session', req.get('mcp-session-id')];
  // A rotated token can reduce the current grant, but cannot reset its bound target.
  const familyId = getAuthRefreshFamilyId(auth);
  const credential = familyId ? ['refresh-family', familyId] : ['access-token', auth?.token];
  return createHash('sha256')
    .update(JSON.stringify([auth?.clientId, credential, scope]))
    .digest('hex');
}

interface TargetBinding {
  target: string;
  templateBindingId?: string;
  active: number;
  lastAccess: number;
}

/** One listener's raw routing pins. Never evict a live exchange to admit another caller. */
export class ModernRawTargets {
  private readonly bindings = new Map<string, TargetBinding>();

  retain(req: Request, auth: AuthInfo | undefined, config: InboundConnectionConfig): () => void {
    const target = config.rawTargetServer;
    if (target === undefined) throw new Error('Raw passthrough target is missing');
    const now = Date.now();
    for (const [key, binding] of this.bindings) {
      if (binding.templateBindingId || binding.active) continue;
      if (now - binding.lastAccess >= RUNTIME_CATALOG_SCOPE_TTL_MS) this.bindings.delete(key);
    }
    const key = scopeKey(req, auth, config);
    let binding = this.bindings.get(key);
    if (binding) {
      binding.lastAccess = now;
      resolveRawPassthroughTarget(true, [target], { expectedTargetServer: binding.target });
    } else {
      if (this.bindings.size >= MAX_RUNTIME_CATALOG_SCOPES)
        throw new Error('Raw passthrough session capacity exceeded');
      binding = { target, templateBindingId: config.logicalTemplateBindingId, active: 0, lastAccess: now };
      this.bindings.set(key, binding);
    }
    binding.active++;
    return () => {
      binding.active--;
      binding.lastAccess = Date.now();
    };
  }

  forgetTemplate(bindingId: string): void {
    for (const [key, binding] of this.bindings) {
      if (binding.templateBindingId === bindingId) this.bindings.delete(key);
    }
  }

  clear(): void {
    this.bindings.clear();
  }
}
