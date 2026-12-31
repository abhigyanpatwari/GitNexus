import type { ParsedFile, Scope, SymbolDefinition, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { GoConstantCaptures, GoConstantFact } from './constant-captures.js';
import { indexGoDeclarationPackages, type GoDeclarationPackages } from './declaration-packages.js';
import { goSimpleName, isExportedGoName } from './name-fallback-visibility.js';
import { findGoPackageDeclaration } from './type-conversions.js';

type Modules = ReadonlyMap<string, Scope>;

export interface GoConstantFileEvidence {
  namespaces: ReadonlyMap<string, ReadonlySet<string>>;
  conversions: ReadonlyMap<string, SymbolDefinition>;
}

interface TypedConstant {
  owner: SymbolDefinition;
  type: TypeRef;
}

const constantTypes = new WeakMap<
  ScopeResolutionIndexes['scopeTree'],
  Map<string, TypedConstant>
>();

export function goDerivedConstant(indexes: ScopeResolutionIndexes, def: SymbolDefinition) {
  return constantTypes.get(indexes.scopeTree)?.get(def.nodeId);
}

function importedConstantFiles(
  name: string,
  files: ReadonlySet<string> | undefined,
  packages: GoDeclarationPackages,
) {
  return files && isExportedGoName(name) && packages.onePackage(files) ? files : undefined;
}

function constantTarget(
  initializer: GoConstantFact['initializer'],
  evidence: GoConstantFileEvidence,
  siblings: ReadonlySet<string>,
  packages: GoDeclarationPackages,
  modules: Modules,
) {
  if (initializer.kind === 'conversion') return evidence.conversions.get(initializer.range);
  const { name, qualifier } = initializer;
  const files = qualifier
    ? importedConstantFiles(name, evidence.namespaces.get(qualifier), packages)
    : siblings;
  const def = files && findGoPackageDeclaration(name, files, modules);
  const kind = initializer.kind === 'type' ? 'Class' : 'Const';
  return def?.type === kind ? def : undefined;
}

interface ConstantGraph {
  typed: Map<string, TypedConstant>;
  aliases: Map<string, string[]>;
}

function bindFileConstants(
  file: ParsedFile,
  modules: Modules,
  evidence: GoConstantFileEvidence,
  packages: GoDeclarationPackages,
  graph: ConstantGraph,
) {
  const facts = (file.captureSideChannel as GoConstantCaptures | undefined)?.constants;
  const siblings = packages.filesFor(file.filePath);
  if (!facts || !siblings) return;
  const current = new Set([file.filePath]);
  for (const { name, initializer } of facts) {
    const def = findGoPackageDeclaration(name, current, modules);
    if (def?.type !== 'Const') continue;
    const target = constantTarget(initializer, evidence, siblings, packages, modules);
    if (target) bindConstant(def, target, modules, graph);
  }
}

function bindConstant(
  def: SymbolDefinition,
  target: SymbolDefinition,
  modules: Modules,
  graph: ConstantGraph,
) {
  if (target.type === 'Const') {
    const aliases = graph.aliases.get(target.nodeId) ?? [];
    aliases.push(def.nodeId);
    graph.aliases.set(target.nodeId, aliases);
    return;
  }
  // Both package lookup and a proven conversion select their owner from these modules.
  const scope = modules.get(target.filePath);
  graph.typed.set(def.nodeId, {
    owner: target,
    type: { rawName: goSimpleName(target), declaredAtScope: scope.id, source: 'annotation' },
  });
}

/** Resolve the captured package constants once per workspace. The type stays
 * anchored to its definition even when an alias re-exports it through a third file. */
export function prepareGoConstantBindings(
  files: readonly ParsedFile[],
  modules: Modules,
  indexes: ScopeResolutionIndexes,
  contents: ReadonlyMap<string, string>,
  evidenceByFile: ReadonlyMap<string, GoConstantFileEvidence>,
): void {
  const packages = indexGoDeclarationPackages(indexes, modules, contents);
  const graph: ConstantGraph = { typed: new Map(), aliases: new Map() };
  for (const file of files) {
    const evidence = evidenceByFile.get(file.filePath);
    if (evidence) bindFileConstants(file, modules, evidence, packages, graph);
  }
  // Map iteration includes additions. Propagate only from proven types, so
  // cycles and aliases to untyped values never seed a result.
  for (const [source, value] of graph.typed) {
    for (const alias of graph.aliases.get(source) ?? []) {
      if (!graph.typed.has(alias)) graph.typed.set(alias, value);
    }
  }
  constantTypes.set(indexes.scopeTree, graph.typed);
}
