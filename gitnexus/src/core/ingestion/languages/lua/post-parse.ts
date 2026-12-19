/**
 * Lua `postParse` hook: attaches deferred `ownerNameHint` on Lua `Method` and
 * `Property` nodes to their owning `Class` via exact `lookupClassByQualifiedName`,
 * mutating `ownerId`, registering into `model.methods`/`model.fields`, and emitting
 * `HAS_METHOD` / `HAS_PROPERTY` edges.
 */

import { EdgeConfidence, SupportedLanguages, type SymbolDefinition } from 'gitnexus-shared';
import { generateId } from '../../../../lib/utils.js';
import type { KnowledgeGraph } from '../../../graph/types.js';
import type { PostParseContext } from '../../language-provider.js';

function dedupeLuaClassesByNodeId(
  graph: KnowledgeGraph,
  rawDefs: readonly SymbolDefinition[],
): SymbolDefinition[] {
  const byId = new Map<string, SymbolDefinition>();
  for (const def of rawDefs) {
    if (byId.has(def.nodeId)) continue;
    if (graph.getNode(def.nodeId)?.properties.language !== SupportedLanguages.Lua) continue;
    byId.set(def.nodeId, def);
  }
  return [...byId.values()];
}

export const luaPostParse = (ctx: PostParseContext): void => {
  ctx.graph.forEachNode((node) => {
    if (node.properties.language !== SupportedLanguages.Lua) return;
    if (node.label !== 'Method' && node.label !== 'Property') return;

    const hint =
      typeof node.properties.ownerNameHint === 'string' ? node.properties.ownerNameHint : null;
    const isLocal = node.properties.ownerIsLocal === true;

    if (typeof node.properties.ownerId === 'string' || !hint) {
      delete node.properties.ownerNameHint;
      delete node.properties.ownerIsLocal;
      return;
    }

    // Exact qualified lookup only (never lookupClassByName -> prevents B colliding with A.B).
    const rawDefs = ctx.model.types.lookupClassByQualifiedName(hint);
    const defs = dedupeLuaClassesByNodeId(ctx.graph, rawDefs);
    const filePath = String(node.properties.filePath ?? '');
    const sameFile = defs.filter(
      (d) => ctx.graph.getNode(d.nodeId)?.properties.filePath === filePath,
    );
    const strictSameFile = isLocal || hint.includes('$');
    const owner =
      sameFile.length === 1
        ? sameFile[0]
        : !strictSameFile && defs.length === 1
          ? defs[0]
          : undefined;

    delete node.properties.ownerNameHint;
    delete node.properties.ownerIsLocal;
    if (!owner) return;

    node.properties.ownerId = owner.nodeId;
    const memberName = String(node.properties.name ?? '');
    const def = ctx.model.symbols
      .lookupExactAll(filePath, memberName)
      .find((d) => d.nodeId === node.id);
    if (def) {
      def.ownerId = owner.nodeId;
      if (node.label === 'Method') {
        ctx.model.methods.register(owner.nodeId, memberName, def);
      } else {
        ctx.model.fields.register(owner.nodeId, memberName, def);
      }
    }

    const edgeType = node.label === 'Method' ? 'HAS_METHOD' : 'HAS_PROPERTY';
    ctx.graph.addRelationship({
      id: generateId(edgeType, `${owner.nodeId}->${node.id}`),
      sourceId: owner.nodeId,
      targetId: node.id,
      type: edgeType,
      confidence: EdgeConfidence.memberOwnership,
      reason: '',
    });
  });
};
