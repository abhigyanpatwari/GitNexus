import type { SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { invocationFacts, invocationTypeNames } from './extension-facts.js';

/** Levels contain all source parts of a type. Interfaces contribute receiver
 * conversions, but their default members are only callable on interface receivers. */
export interface InvocationHierarchy {
  readonly levels: readonly (readonly SymbolDefinition[])[];
  readonly owners: ReadonlyMap<string, number>;
  readonly incomplete: boolean;
}

/** `object` has no workspace declaration. System.Object, global::System.Object and
 * Object (under `using System`) name the same root class; the workspace lookup comes
 * first because a source type can declare its own Object. */
const FRAMEWORK_OBJECT = /^(?:(?:global::)?System\.)?Object$/u;

const hierarchies = new WeakMap<ScopeResolutionIndexes, Map<string, InvocationHierarchy>>();

function buildHierarchy(
  owner: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): InvocationHierarchy {
  const names = invocationTypeNames(scopes);
  const levels: SymbolDefinition[][] = [];
  const owners = new Map<string, number>();
  const visited = new Set<string>();
  const queue: { parts: readonly SymbolDefinition[]; depth: number }[] = [];
  let incomplete = false;
  function enqueue(parts: readonly SymbolDefinition[] | undefined, depth: number): void {
    if (
      !parts?.length ||
      (parts.length > 1 && parts.some((p) => !invocationFacts(p, scopes)?.partial))
    ) {
      incomplete = true;
      return;
    }
    const first = parts[0];
    if (visited.has(first.nodeId)) return;
    visited.add(first.nodeId);
    queue.push({ parts, depth });
    for (const part of parts) owners.set(part.nodeId, depth);
    if (owner.type === 'Interface' || first.type !== 'Interface') {
      if (!levels[depth]) levels[depth] = [];
      levels[depth].push(...parts);
    }
  }
  enqueue(names?.parts(owner), 0);
  function enqueueBases(part: SymbolDefinition, depth: number): void {
    const facts = invocationFacts(part, scopes);
    if (!facts) incomplete = true;
    for (const base of facts?.bases ?? []) {
      if (base === 'object') continue;
      const declarations = names?.lookup(part, base);
      if (!declarations?.length && FRAMEWORK_OBJECT.test(base)) continue;
      enqueue(declarations, depth + 1);
    }
  }
  for (const { parts, depth } of queue) {
    for (const part of parts) enqueueBases(part, depth);
  }
  return { levels: levels.filter(Boolean), owners, incomplete };
}

export function invocationHierarchy(
  owner: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): InvocationHierarchy {
  let cache = hierarchies.get(scopes);
  if (!cache) {
    cache = new Map();
    hierarchies.set(scopes, cache);
  }
  const known = cache.get(owner.nodeId);
  if (known) return known;
  const hierarchy = buildHierarchy(owner, scopes);
  cache.set(owner.nodeId, hierarchy);
  return hierarchy;
}
