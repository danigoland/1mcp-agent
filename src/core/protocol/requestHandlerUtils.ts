import { getConfiguredServerTargets } from '@src/config/configuredServerTargets.js';
import { attachCatalogCursorOwner, CapabilityCatalog } from '@src/core/capabilities/capabilityCatalog.js';
import {
  type CapabilityVisibility,
  createCapabilityVisibility,
  getResourceRouteOwner,
} from '@src/core/capabilities/capabilityVisibility.js';
import { acquireRuntimeCapabilityCatalog } from '@src/core/capabilities/runtimeCapabilityCatalog.js';
import { SchemaCache } from '@src/core/capabilities/schemaCache.js';
import { ToolRegistry } from '@src/core/capabilities/toolRegistry.js';
import { byCapabilities } from '@src/core/filtering/clientFiltering.js';
import { FilteringService } from '@src/core/filtering/filteringService.js';
import { extractUniqueServerNames, resolveRawPassthroughTarget } from '@src/core/passthrough/rawPassthrough.js';
import { createConnectionResolver } from '@src/core/server/connectionResolver.js';
import { ServerManager } from '@src/core/server/serverManager.js';
import {
  InboundConnection,
  type InboundConnectionConfig,
  OutboundConnection,
  OutboundConnections,
} from '@src/core/types/index.js';
import type { MCPServerParams } from '@src/core/types/transport.js';
import { PresetManager } from '@src/domains/preset/manager/presetManager.js';
import { TagQueryEvaluator } from '@src/domains/preset/parsers/tagQueryEvaluator.js';
import { getProjectBinding } from '@src/domains/project-selection/projectBindingScope.js';
import { isProjectBackendVisible } from '@src/domains/project-selection/projectPolicy.js';
import { createProjectBindingId } from '@src/domains/project-selection/projectSelection.js';
import type { ContextData } from '@src/types/context.js';

export function getRequestSession(inboundConn: InboundConnection): string | undefined {
  const current = getProjectBinding();
  if (current) return current.bindingId;
  if (inboundConn.bindingId) return inboundConn.bindingId;
  const context = inboundConn.context;
  if (context?.sessionId && context.project && context.user && context.environment) {
    return createProjectBindingId(context.sessionId, context as ContextData);
  }
  return context?.sessionId;
}

export async function createCapabilityCatalogFromConnections(
  connections: OutboundConnections,
  getServerConfigs: () => Record<string, MCPServerParams> = getConfiguredServerTargets,
): Promise<CapabilityCatalog> {
  const snapshot = await acquireRuntimeCapabilityCatalog(connections, undefined, { serverConfigs: getServerConfigs() });
  const registry = ToolRegistry.fromGeneration(
    snapshot.generation,
    new Map(Array.from(snapshot.connections, ([key, connection]) => [key, connection.tags])),
    snapshot.connections,
    snapshot.isCurrent,
  );

  return new CapabilityCatalog({
    getToolRegistry: () => registry,
    schemaCache: new SchemaCache({ maxEntries: 100 }),
    outboundConnections: new Map(snapshot.connections),
    getServerConfigs,
    templateHashProvider: ServerManager.current.getTemplateServerManager(),
  });
}

/** Create the runtime Capability Catalog used by protocol capability walks. */
export function createProtocolCapabilityCatalog(
  connections: OutboundConnections,
  getServerConfigs: () => Record<string, MCPServerParams> = getConfiguredServerTargets,
): CapabilityCatalog {
  return new CapabilityCatalog({
    getToolRegistry: ToolRegistry.empty,
    schemaCache: new SchemaCache({ maxEntries: 100 }),
    outboundConnections: connections,
    getServerConfigs,
  });
}

export function resolveOutboundConnection(
  clientName: string,
  sessionId: string | undefined,
  outboundConns: OutboundConnections,
  inboundConn?: InboundConnection,
): OutboundConnection | undefined {
  const scopedConns = filterConnectionsForSession(outboundConns, sessionId);
  const filteredConns = inboundConn ? FilteringService.getFilteredConnections(scopedConns, inboundConn) : scopedConns;
  const templateServerManager = ServerManager.current.getTemplateServerManager();
  const resolver = createConnectionResolver(filteredConns, templateServerManager);
  return resolver.resolve(clientName, sessionId);
}

export function filterConnectionsForSession(
  outboundConns: OutboundConnections,
  sessionId: string | undefined,
): OutboundConnections {
  const templateServerManager = ServerManager.current.getTemplateServerManager();
  const resolver = createConnectionResolver(outboundConns, templateServerManager);
  return resolver.filterForSession(sessionId);
}

/** Resolve request-time Filter Selection into a Server Candidate Set. */
export function resolveLazyCapabilityVisibility(
  outboundConns: OutboundConnections,
  inboundConn: InboundConnection,
  sessionId: string | undefined,
): CapabilityVisibility {
  return resolveCapabilityVisibility(outboundConns, inboundConn, sessionId, 'tools');
}

function resolveCapabilityFilterConfig(inboundConn: InboundConnectionConfig): InboundConnectionConfig | undefined {
  if (!inboundConn.rawPassthrough || inboundConn.tagFilterMode !== 'preset') return inboundConn;
  if (!inboundConn.presetName) return undefined;

  // A raw session keeps its bound target but reevaluates its named preset against live state.
  const tagQuery = PresetManager.getInstance().getPreset(inboundConn.presetName)?.tagQuery;
  if (!tagQuery || !TagQueryEvaluator.validateQuery(tagQuery).isValid) return undefined;
  return { ...inboundConn, tagQuery };
}

/** Resolve request-time Filter Selection into a catalog-enforced Server Candidate Set. */
export function resolveCapabilityVisibility(
  outboundConns: OutboundConnections,
  inboundConn: InboundConnectionConfig,
  sessionId: string | undefined,
  capability: 'tools' | 'resources' | 'prompts',
): CapabilityVisibility {
  const current = getProjectBinding();
  sessionId = current?.bindingId ?? inboundConn.bindingId ?? sessionId;
  const templateManager = ServerManager.current.getTemplateServerManager();
  const projectContext = current?.context ?? (sessionId ? templateManager?.getBindingContext?.(sessionId) : undefined);
  const projectPolicies = sessionId ? (templateManager?.getBindingPolicies?.(sessionId) ?? []) : [];
  // Scope template instances before applying client filters and availability.
  const sessionScoped = filterConnectionsForSession(outboundConns, sessionId);
  const filterConfig = resolveCapabilityFilterConfig(inboundConn);
  const tagAndPresetScoped = filterConfig ? FilteringService.getFilteredConnections(sessionScoped, filterConfig) : [];
  const capabilityRequirement =
    capability === 'tools' ? { tools: {} } : capability === 'resources' ? { resources: {} } : { prompts: {} };
  const candidates = new Map(
    Array.from(tagAndPresetScoped).filter(([, connection]) =>
      isProjectBackendVisible(getConfiguredServerTargets()[connection.name], projectContext, projectPolicies),
    ),
  );
  if (inboundConn.rawPassthrough) {
    resolveRawPassthroughTarget(true, extractUniqueServerNames(candidates), {
      lazyEnabled: ServerManager.current.getLazyLoadingOrchestrator?.()?.isEnabled() === true,
      expectedTargetServer: inboundConn.rawTargetServer,
    });
  }
  const capable = byCapabilities(capabilityRequirement)(candidates);

  const visibility = createCapabilityVisibility(
    Array.from(
      capable.entries(),
      ([connectionKey, connection]) => [connectionKey, connection.name || connectionKey.split(':')[0]] as const,
    ),
    sessionId,
    {
      grantedTags: inboundConn.grantedTags,
      tagFilterMode: inboundConn.tagFilterMode,
      tags: inboundConn.tags,
      tagExpression: inboundConn.tagExpression,
      tagQuery: filterConfig?.tagQuery,
      presetName: inboundConn.presetName,
      ...(inboundConn.rawPassthrough ? { rawPassthrough: true, rawTargetServer: inboundConn.rawTargetServer } : {}),
    },
    capability === 'resources' ? getResourceRouteOwner(inboundConn.context) : undefined,
  );
  const targetedVisibility = {
    ...visibility,
    ...(projectContext ? { projectContext } : {}),
    ...(inboundConn.rawPassthrough ? { rawPassthrough: true, rawTargetServer: inboundConn.rawTargetServer } : {}),
  };
  if (capability === 'tools') attachCatalogCursorOwner(targetedVisibility, inboundConn.context);
  return targetedVisibility;
}
