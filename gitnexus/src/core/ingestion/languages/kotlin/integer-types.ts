import type { ParsedFile, Range, Scope, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { declarationPosition } from './package-facts.js';
import { indexAliases, kotlinLambdaFacts, visibleAliases } from './lambda-types.js';

// Keep the original signature and graph ID intact. In particular a caller
// and a declaration can have different bindings for the same spelling.
const parameterViews = new WeakMap<SymbolDefinition, readonly string[]>();

export function integerParameterTypes(def: SymbolDefinition): readonly string[] | undefined {
  return parameterViews.get(def);
}

interface IntegerAlias {
  readonly isPrivate: boolean;
  readonly spelling?: string;
}

interface IntegerIndex {
  readonly scopes: ScopeResolutionIndexes;
  readonly aliases: ReturnType<typeof indexAliases>;
  readonly files: ReadonlyMap<string, ParsedFile>;
  readonly targets: Map<string, ReadonlyMap<string, IntegerAlias>>;
}

function typeBinding(scope: ScopeId, name: string, index: IntegerIndex): string | SymbolDefinition {
  const path = index.scopes.scopeTree.getScope(scope)?.filePath;
  const file = path && index.files.get(path);
  if (!file) return '';
  const claim = lookupNameClaim(scope, name, index.scopes, { purpose: 'type' });
  const defs = claim.bindings.length
    ? claim.bindings.map(({ def }) => def)
    : visibleAliases(file, name, index.aliases).filter(
        (def) => def.filePath === file.filePath || !aliasTarget(def, index)?.isPrivate,
      );
  if (!defs.length) {
    if (claim.status !== 'absent') return '';
    return name === 'Int' ? 'kotlin.Int' : name;
  }
  const def = defs[0];
  if (defs.some((other) => other.nodeId !== def.nodeId)) return '';
  if (def.type === 'TypeAlias') return def;
  if (def.type !== 'Class' && def.type !== 'Interface') return '';
  return name === 'Int' ? '<Int:' + def.nodeId + '>' : name;
}

function aliasTarget(def: SymbolDefinition, index: IntegerIndex): IntegerAlias | undefined {
  if (!def.nameRange) return;
  let targets = index.targets.get(def.filePath);
  if (!targets) {
    const facts = kotlinLambdaFacts.get(def.filePath);
    const entries = new Map<string, IntegerAlias>();
    for (const [position, visibility, , spelling] of facts?.aliases ?? []) {
      entries.set(position, { isPrivate: visibility === 'private', spelling });
    }
    // Function type aliases have visibility but no nominal integer target.
    for (const [position, visibility] of facts?.declarations ?? []) {
      if (visibility === 'private') entries.set(position, { isPrivate: true });
    }
    targets = entries;
    index.targets.set(def.filePath, targets);
  }
  return targets.get(declarationPosition(def.nameRange));
}

// Each alias target is interpreted in the declaring file, including its
// imports. Carry nullability through the chain and stop on malformed cycles.
function integerName(scope: ScopeId, index: IntegerIndex): string {
  let binding = typeBinding(scope, 'Int', index);
  if (typeof binding === 'string') return binding;
  const visited = new Set<string>();
  let nullable = false;
  while (typeof binding !== 'string') {
    if (visited.has(binding.nodeId)) return '';
    visited.add(binding.nodeId);
    const file = index.files.get(binding.filePath);
    const target = aliasTarget(binding, index)?.spelling;
    if (!file || !target) return '';
    nullable ||= target.endsWith('?');
    binding = typeBinding(file.moduleScope, target.replace(/\?$/, ''), index);
  }
  return nullable ? nullableIntegerType(binding) : binding;
}

// An alias can already denote a nullable type. An unresolved binding must
// stay opaque, even when a use of that name carries a nullable suffix.
export function nullableIntegerType(name: string): string {
  return !name || name.endsWith('?') ? name : name + '?';
}

// Local classifiers come into scope in declaration order. Class and module
// members are visible throughout their declaration scope.
function precedesParameter(def: SymbolDefinition, at: Range): boolean {
  const name = def.nameRange;
  if (!name || def.type !== 'Class') return false;
  return (
    name.startLine < at.startLine ||
    (name.startLine === at.startLine && name.startCol < at.startCol)
  );
}

function bindParameters(scope: Scope, resolve: (id: ScopeId, position?: Range) => string): void {
  for (const def of scope.ownedDefs) {
    const types = def.declaredParameterTypes ?? def.parameterTypes;
    if (!types?.some((type) => type === 'Int' || type === 'Int?')) continue;
    const name = resolve(scope.id, def.nameRange);
    if (name === 'kotlin.Int') {
      parameterViews.delete(def);
      continue;
    }
    const parameters = types.map((type) => {
      if (type === 'Int?') return nullableIntegerType(name);
      return type === 'Int' ? name : type;
    });
    parameterViews.set(def, parameters);
  }
}

/** Resolve a potentially shadowed default import only after linking. */
export function kotlinIntegerTypes(files: readonly ParsedFile[], scopes: ScopeResolutionIndexes) {
  const index: IntegerIndex = {
    scopes,
    aliases: indexAliases(files),
    files: new Map(files.map((file) => [file.filePath, file])),
    targets: new Map(),
  };
  const names = new Map<ScopeId, string>();
  function resolve(scope: ScopeId, outsideLocals = false, signature?: Range): string {
    if (outsideLocals) {
      let current = scopes.scopeTree.getScope(scope);
      while (current?.parent && current.kind !== 'Class' && current.kind !== 'Module') {
        if (
          signature &&
          current.bindings.get('Int')?.some(({ def }) => precedesParameter(def, signature))
        )
          break;
        current = scopes.scopeTree.getParent(current.id);
      }
      if (!current) return '';
      scope = current.id;
    }
    const known = names.get(scope);
    if (known !== undefined) return known;
    const name = integerName(scope, index);
    names.set(scope, name);
    return name;
  }
  const parameterType = (scope: ScopeId, at?: Range) => resolve(scope, true, at);
  for (const file of files) {
    for (const scope of file.scopes) bindParameters(scope, parameterType);
  }
  return resolve;
}
