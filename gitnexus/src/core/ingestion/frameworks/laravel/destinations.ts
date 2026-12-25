import type { GraphNode, Range } from 'gitnexus-shared';
import { generateId } from '../../../../lib/utils.js';
import type { KnowledgeGraph } from '../../../graph/types.js';
import { destinationNodeKey } from '../../destination-key.js';
import type { PipelineContext } from '../../pipeline-phases/types.js';

export type LaravelDestinationRole = 'producer' | 'consumer';

/** One static async destination site produced by Laravel extraction. */
export interface LaravelDestinationSite {
  readonly role: LaravelDestinationRole;
  readonly filePath: string;
  readonly ownerScopeId: string;
  readonly ownerRange?: Range;
  readonly broker: string;
  /** Present only when the address is safe to join on. */
  readonly address?: string;
  readonly unresolvedReason?: string;
  readonly unresolvedRaw?: string;
  readonly edgeReason: string;
  /** Provenance label stored on the Destination node (`resolution` property). */
  readonly resolutionVia?: string;
}

export interface LaravelDestinationsOutput {
  readonly sites: readonly LaravelDestinationSite[];
}

/** Broker label for app-local Laravel events (not a message broker). */
export const LARAVEL_EVENT_BROKER = 'laravel-event';

/** Broker prefix for Laravel queue Destinations; payload is `JSON.stringify([appRoot, connection])`. */
export const LARAVEL_QUEUE_BROKER_PREFIX = 'laravel-queue:';

export function normalizeLaravelAppRoot(appRoot: string): string {
  let norm = appRoot.trim().replaceAll('\\', '/').replace(/\/+/g, '/');
  while (norm.startsWith('./')) norm = norm.slice(2);
  norm = norm.replace(/\/+$/, '');
  return norm === '.' ? '' : norm;
}

export function laravelQueueBroker(appRoot: string, connection: string): string {
  return `${LARAVEL_QUEUE_BROKER_PREFIX}${JSON.stringify([normalizeLaravelAppRoot(appRoot), connection])}`;
}

function canonicalEventFqn(eventFqn: string): string {
  return eventFqn
    .trim()
    .replace(/^\\+/, '')
    .replace(/\\/g, '.')
    .replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

export function laravelEventAddress(appRoot: string, eventFqn: string): string {
  const normalized = normalizeLaravelAppRoot(appRoot);
  const root = normalized === '' ? '.' : normalized;
  return `${root}::${canonicalEventFqn(eventFqn)}`;
}

function callableOwnersByRange(graph: KnowledgeGraph): ReadonlyMap<string, GraphNode | null> {
  const owners = new Map<string, GraphNode | null>();
  for (const node of graph.iterNodes()) {
    if (
      (node.label !== 'Method' && node.label !== 'Function') ||
      typeof node.properties.filePath !== 'string'
    ) {
      continue;
    }
    const key = `${node.properties.filePath}\0${node.properties.startLine}\0${node.properties.endLine}`;
    owners.set(key, owners.has(key) ? null : node);
  }
  return owners;
}

function ownerKey(filePath: string, range: Range): string {
  return `${filePath}\0${range.startLine - 1}\0${range.endLine - 1}`;
}

function laravelDestinationNodeId(site: LaravelDestinationSite): string {
  if (site.address !== undefined) {
    return generateId('Destination', destinationNodeKey(site.broker, site.address));
  }
  const position = site.ownerRange
    ? `${site.ownerRange.startLine}:${site.ownerRange.startCol}:${site.ownerRange.endLine}:${site.ownerRange.endCol}`
    : 'no-range';
  return generateId(
    'Destination',
    [
      site.filePath,
      site.ownerScopeId,
      position,
      site.role,
      site.edgeReason,
      site.unresolvedRaw ?? '',
    ].join(':'),
  );
}

export function emitLaravelDestinationSitesOnGraph(
  ctx: PipelineContext,
  sites: readonly LaravelDestinationSite[],
): void {
  if (sites.length === 0) return;
  const owners = callableOwnersByRange(ctx.graph);
  for (const site of sites) {
    const connects = site.address !== undefined;
    const nodeId = laravelDestinationNodeId(site);
    const isNew = ctx.graph.getNode(nodeId) === undefined;
    const resolutionLabel = site.resolutionVia ?? 'laravel-static';
    if (isNew) {
      ctx.graph.addNode({
        id: nodeId,
        label: 'Destination',
        properties: {
          name: site.address ?? site.unresolvedRaw ?? site.edgeReason,
          ...(connects
            ? { filePath: '', address: site.address, resolution: resolutionLabel }
            : {
                filePath: site.filePath,
                ...(site.ownerRange === undefined
                  ? {}
                  : {
                      startLine: site.ownerRange.startLine - 1,
                      endLine: site.ownerRange.endLine - 1,
                    }),
                resolution: site.unresolvedReason ?? 'unresolved',
              }),
          broker: site.broker,
        },
      });
    }
    const type = site.role === 'consumer' ? 'CONSUMES_FROM' : 'PUBLISHES_TO';
    const owner =
      site.ownerRange === undefined
        ? undefined
        : (owners.get(ownerKey(site.filePath, site.ownerRange)) ?? undefined);
    const sourceId = owner?.id ?? generateId('File', site.filePath);
    if (owner === undefined && ctx.graph.getNode(sourceId) === undefined) continue;
    ctx.graph.addRelationship({
      id: generateId(type, `${sourceId}->${nodeId}:${site.edgeReason}`),
      sourceId,
      targetId: nodeId,
      type,
      confidence: 1.0,
      reason: site.edgeReason,
    });
  }
}
