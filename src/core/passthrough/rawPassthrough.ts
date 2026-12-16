import { FilteringService } from '@src/core/filtering/filteringService.js';
import { type InboundConnectionConfig, type OutboundConnections } from '@src/core/types/index.js';
import { ErrorCode } from '@src/sdk/contracts/index.js';
import { MCPError } from '@src/utils/core/errorTypes.js';

export interface RawPassthroughContext {
  enabled: boolean;
  targetServer?: string;
}

export interface ResolveRawPassthroughOptions {
  lazyEnabled?: boolean;
  expectedTargetServer?: string;
}

export class RawPassthroughTargetError extends MCPError {
  constructor(message: string) {
    super(message, ErrorCode.InvalidParams);
    Object.setPrototypeOf(this, RawPassthroughTargetError.prototype);
  }
}

/**
 * Parse the inbound HTTP `raw` query parameter.
 *
 * Accepts `'1'` / `'true'` (enabled) and `'0'` / `'false'` / `undefined` (disabled),
 * case-insensitively. Any other value (including duplicate query params) fails closed.
 */
export function parseRawQueryParam(value: unknown): boolean {
  if (value === undefined) {
    return false;
  }

  if (typeof value !== 'string') {
    throw new MCPError('Invalid raw query parameter: expected 1, true, 0, or false', ErrorCode.InvalidParams);
  }

  const normalized = value.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true') {
    return true;
  }
  if (normalized === '0' || normalized === 'false') {
    return false;
  }

  throw new MCPError('Invalid raw query parameter: expected 1, true, 0, or false', ErrorCode.InvalidParams);
}

/**
 * Extract sorted unique logical server names from a filtered connection map.
 */
export function extractUniqueServerNames(connections: OutboundConnections): string[] {
  return Array.from(
    new Set(Array.from(connections.entries(), ([key, connection]) => connection.name || key.split(':')[0])),
  ).sort();
}

/**
 * Resolve single-server raw passthrough activation with fail-closed guardrails.
 */
export function resolveRawPassthroughTarget(
  rawEnabled: boolean,
  filteredServerNames: string[],
  options: ResolveRawPassthroughOptions = {},
): RawPassthroughContext {
  if (!rawEnabled) {
    return { enabled: false };
  }

  if (options.lazyEnabled) {
    throw new RawPassthroughTargetError('raw=1 cannot be combined with lazy meta-tools');
  }

  const unique = Array.from(new Set(filteredServerNames)).sort();
  if (unique.length === 0) {
    throw new RawPassthroughTargetError('raw=1 requires exactly 1 matching upstream server; matched 0');
  }

  if (unique.length > 1) {
    throw new RawPassthroughTargetError(
      `raw=1 requires exactly 1 matching upstream server; matched ${unique.length} (${unique.join(', ')})`,
    );
  }

  if (options.expectedTargetServer !== undefined && unique[0] !== options.expectedTargetServer) {
    throw new RawPassthroughTargetError(
      `raw=1 session target '${options.expectedTargetServer}' is no longer the sole matching upstream server; matched 1 (${unique[0]})`,
    );
  }

  return { enabled: true, targetServer: unique[0] };
}

/**
 * Filter connections using the inbound config and resolve single-server raw passthrough overrides.
 */
export function applyRawPassthroughConfig(
  connections: OutboundConnections,
  config: InboundConnectionConfig,
  options: ResolveRawPassthroughOptions = {},
): InboundConnectionConfig {
  const filtered = FilteringService.getFilteredConnections(connections, config);
  const rawContext = resolveRawPassthroughTarget(true, extractUniqueServerNames(filtered), options);
  return {
    ...config,
    rawPassthrough: true,
    rawTargetServer: rawContext.targetServer,
  };
}
