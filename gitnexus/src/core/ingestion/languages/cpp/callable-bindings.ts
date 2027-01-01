/** Ordinary unqualified callable lookup and ADL barriers owned by C++. */
import type {
  BindingRef,
  NameLookupOptions,
  Scope,
  ScopeId,
  SourcePosition,
  SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { lookupBindingsAt, lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { definitionIdPosition } from '../../scope-resolution/utils/definition-id.js';
import { normalizeCppTemplateArgType } from './arity-metadata.js';
import type { CppConstraintPayload } from './constraint-extractor.js';
import {
  cppCallableNamespace,
  cppUnqualifiedFunctionVisible,
  isCppAnonymousNamespaceScope,
  isFileLocal,
} from './file-local-linkage.js';
import { enclosingNamespaces } from './inline-namespaces.js';
import { cppHeaderVisibleBefore } from './include-closure.js';
import { CPP_FUNDAMENTAL_POINTEE } from './interpret.js';
import { cppDependentReturnType, cppTemplateTokens } from './template-parameters.js';
import type { cppTemplateReturnName } from './type-aliases.js';

function includedOverloads(
  name: string,
  bindings: readonly BindingRef[],
  indexes: ScopeResolutionIndexes,
) {
  const additions: BindingRef[] = [];
  const seen = new Set(bindings.map((binding) => binding.def.nodeId));
  for (const binding of bindings) {
    const edge = binding.via;
    if (
      edge?.kind !== 'wildcard-expanded' ||
      edge.targetModuleScope === undefined ||
      binding.def.type !== 'Function'
    )
      continue;
    const target = indexes.scopeTree.getScope(edge.targetModuleScope);
    for (const candidate of target?.bindings.get(edge.targetExportedName ?? name) ?? []) {
      const def = candidate.def;
      if (
        def.type !== 'Function' ||
        def.ownerId !== undefined ||
        def.qualifiedName !== binding.def.qualifiedName ||
        seen.has(def.nodeId)
      )
        continue;
      seen.add(def.nodeId);
      additions.push({
        ...binding,
        def,
        via: { ...edge, targetDefId: def.nodeId },
        ...(edge.atRange === undefined
          ? {}
          : {
              declarationRange: edge.atRange,
              availableFrom: {
                startLine: edge.atRange.endLine,
                startCol: edge.atRange.endCol,
              },
            }),
      });
    }
  }
  return additions;
}

/** A literal include exposes every overload declared in the header's module scope. */
export function populateCppIncludedOverloads(
  indexes: ScopeResolutionIndexes,
  returnName?: typeof cppTemplateReturnName,
): void {
  if (returnName) callableDefinitionScopes.set(indexes.scopeTree, { returnName });
  const augmentations = indexes.bindingAugmentations as Map<ScopeId, Map<string, BindingRef[]>>;
  for (const [scopeId, names] of indexes.bindings) {
    for (const [name, bindings] of names) {
      const additions = includedOverloads(name, bindings, indexes);
      if (additions.length === 0) continue;
      let augmented = augmentations.get(scopeId);
      if (augmented === undefined) {
        augmented = new Map();
        augmentations.set(scopeId, augmented);
      }
      augmented.set(name, [...(augmented.get(name) ?? []), ...additions]);
    }
  }
}

/** A header can declare a function in a namespace reopened in the caller.
 * Its members are deliberately absent from the header's global exports. */
function includedNamespaceFunctions(
  caller: ScopeId,
  name: string,
  scopes: ScopeResolutionIndexes,
  position: SourcePosition,
) {
  const ids = scopes.qualifiedNames.get(name);
  if (!ids.length) return [];
  const path = enclosingNamespaces(scopes, caller, 'callable').join('.');
  const filePath = scopes.scopeTree.getScope(caller)?.filePath;
  if (!path || !filePath) return [];
  const candidates: SymbolDefinition[] = [];
  let nearest = 0;
  for (const id of ids) {
    const def = scopes.defs.get(id);
    if (def?.type !== 'Function' || def.filePath === filePath || def.ownerId) continue;
    const owner = cppCallableNamespace(def, scopes);
    if (!owner || (path !== owner && !path.startsWith(owner + '.'))) continue;
    if (
      owner.length < nearest ||
      !cppHeaderVisibleBefore(scopes, filePath, position.startLine, def.filePath)
    )
      continue;
    // Every matching owner is a prefix of the same caller path.
    if (owner.length > nearest) candidates.length = 0;
    nearest = owner.length;
    candidates.push(def);
  }
  return candidates;
}

/**
 * ISO C++ `[basic.lookup.unqual]` §7: ADL is suppressed when ordinary
 * unqualified lookup finds:
 *   - a name that is NOT a function or function template, OR
 *   - a block-scope function declaration that is NOT a using-declaration.
 *
 * Combined walker that stops at the **nearest scope** where `name` has any
 * binding (callable or non-callable) and returns:
 *   - `callables`: Function/Method/Constructor defs found at that scope
 *   - `nonCallableFound`: a non-function binding was present (variable, class, etc.)
 *   - `blockScopeDeclFound`: a callable was found at a Function or Block scope
 *     (block-scope function declaration that blocks ADL)
 *
 * One pass, one stop — no divergence between callable collection and blocker
 * detection.
 *
 * `keepRedeclarations` returns every declaration, for a caller that still has
 * to read the template defaults of each prototype.
 */
export function findCallableBindingsAndAdlBlocker(
  startScope: ScopeId,
  name: string,
  scopes: ScopeResolutionIndexes,
  options?: NameLookupOptions & { readonly keepRedeclarations?: true },
): {
  callables: readonly SymbolDefinition[];
  nonCallableFound: boolean;
  blockScopeDeclFound: boolean;
} {
  // Use the same ownership and provenance selection as every other consumer.
  // Deduplicating finalized and augmented refs before selection can discard the
  // using-declaration range that proves a callable belongs to this scope.
  const claim = lookupNameClaim(startScope, name, scopes, {
    purpose: 'value',
    ...options,
    expandLocalBindings: (scope, local, indexed) =>
      (scope.kind === 'Module' || scope.kind === 'Namespace') &&
      local.every((binding) => binding.def.type === 'Function')
        ? indexed.filter(
            (binding) =>
              binding.def.type === 'Function' && binding.via?.kind === 'wildcard-expanded',
          )
        : [],
  });
  const allowMethodBindings = claim.scope?.kind !== 'Module' && claim.scope?.kind !== 'Namespace';
  const isCallable = (binding: BindingRef): boolean =>
    binding.def.type === 'Function' ||
    (allowMethodBindings && binding.def.type === 'Method') ||
    binding.def.type === 'Constructor';
  const isVisible = (binding: BindingRef) =>
    claim.scope?.kind !== 'Module' ||
    binding.origin !== 'local' ||
    cppUnqualifiedFunctionVisible(binding.def, startScope, scopes);
  const callables = new Map<string, SymbolDefinition>();
  // A visible prototype may supply defaults the body omits. Keep it until
  // all candidates are available, including declarations from headers.
  for (const binding of claim.bindings) {
    if (isCallable(binding) && isVisible(binding)) callables.set(binding.def.nodeId, binding.def);
  }
  if (claim.status === 'absent' && options?.position) {
    for (const def of includedNamespaceFunctions(startScope, name, scopes, options.position)) {
      callables.set(def.nodeId, def);
    }
  }
  addClaimedConstructors(claim, name, scopes, callables);
  const caller = claim.scope ?? scopes.scopeTree.getScope(startScope);
  return {
    callables: options?.keepRedeclarations
      ? [...callables.values()]
      : collapseCppRedeclarations(
          [...callables.values()],
          scopes,
          caller && { filePath: caller.filePath, position: options?.position },
        ),
    nonCallableFound:
      claim.status === 'blocked' || claim.bindings.some((binding) => !isCallable(binding)),
    // Imported functions introduced by using declarations do not suppress ADL.
    blockScopeDeclFound:
      (claim.scope?.kind === 'Function' || claim.scope?.kind === 'Block') &&
      claim.bindings.some((binding) => binding.origin === 'local' && isCallable(binding)),
  };
}

/** A constructor shares the class spelling. Keep compatibility bindings
 * belonging to the selected class, including defaulted constructors that
 * retain the parser's Function label. */
function addClaimedConstructors(
  claim: ReturnType<typeof lookupNameClaim>,
  name: string,
  scopes: ScopeResolutionIndexes,
  callables: Map<string, SymbolDefinition>,
) {
  if (claim.status !== 'resolved' || !claim.scope) return;
  const owners = new Set<string>();
  for (const { def } of claim.bindings) {
    if (def.type === 'Class' || def.type === 'Struct' || def.type === 'Record')
      owners.add(def.nodeId);
  }
  if (!owners.size) return;
  for (const { def } of lookupBindingsAt(claim.scope.id, name, scopes)) {
    if (
      (def.type === 'Constructor' || def.type === 'Method' || def.type === 'Function') &&
      def.ownerId !== undefined &&
      owners.has(def.ownerId)
    )
      callables.set(def.nodeId, def);
  }
}

interface CallableFacts {
  readonly returnName?: typeof cppTemplateReturnName;
  definitions?: {
    readonly files: ReadonlySet<string>;
    readonly anchors: ReadonlySet<string>;
    readonly unnamed: ReadonlyMap<string, readonly string[]>;
  };
}

const callableDefinitionScopes = new WeakMap<ScopeResolutionIndexes['scopeTree'], CallableFacts>();

// A prototype belongs to its block, while a body owns its definition.
// Both names bind in the same namespace across unnamed reopenings.
function collectUnnamedFunctions(
  scope: Scope,
  scopes: ScopeResolutionIndexes,
  unnamed: Map<string, readonly string[]>,
) {
  const owner = enclosingNamespaces(scopes, scope.id, 'lexical');
  for (const refs of scope.bindings.values()) {
    for (const { def } of refs) {
      if (def.type === 'Function') unnamed.set(def.nodeId, owner);
    }
  }
}

function callableDefinitionIndex(scopes: ScopeResolutionIndexes) {
  const facts = callableDefinitionScopes.get(scopes.scopeTree) ?? {};
  if (facts.definitions === undefined) {
    const files = new Set<string>();
    const anchors = new Set<string>();
    const unnamed = new Map<string, readonly string[]>();
    for (const scope of scopes.scopeTree.byId.values()) {
      files.add(scope.filePath);
      if (scope.kind === 'Function') {
        anchors.add(`${scope.filePath}\0${scope.range.startLine}\0${scope.range.startCol}`);
      } else if (scope.kind === 'Namespace' && isCppAnonymousNamespaceScope(scope.id)) {
        collectUnnamedFunctions(scope, scopes, unnamed);
      }
    }
    facts.definitions = { files, anchors, unnamed };
    callableDefinitionScopes.set(scopes.scopeTree, facts);
  }
  return facts.definitions;
}

// Non-type parameters keep their declared type and position. Only omit
// simple literal defaults. Preserve packs, constraints and complex defaults.
function readValueSlot(tokens: readonly string[], start: number, name: string) {
  const index = tokens.indexOf(name, start);
  if (index <= start) return;
  const kind = tokens.slice(start, index).join(' ');
  if (!CPP_FUNDAMENTAL_POINTEE.test(kind) && !['class', 'typename', 'auto'].includes(kind)) return;
  let end = index + 1;
  if (tokens[end] === '=') {
    if (!/^(?:\d+|true|false)$/.test(tokens[end + 1])) return;
    end += 2;
  }
  return { kind: kind === 'class' ? 'typename' : kind, end };
}

function valueTemplateSlots(def: SymbolDefinition, tokens: readonly string[]) {
  if (tokens[0] !== '<' || !def.typeParameters?.length) return;
  const kinds: string[] = [];
  let start = 1;
  for (const param of def.typeParameters) {
    const slot = readValueSlot(tokens, start, param.name);
    if (!slot) return;
    kinds.push(slot.kind);
    if (tokens[slot.end] !== (kinds.length === def.typeParameters.length ? '>' : ',')) return;
    start = slot.end + 1;
  }
  if (start === tokens.length) return kinds;
}

// A concrete return can distinguish function templates too. Resolve a named
// alias at its declaration, retaining cv and declarators from the type-id.
// Dependent names are rebound by position before considering any aliases.
function templateReturnTypeKey(
  def: SymbolDefinition,
  slots: ReadonlyMap<string, number>,
  scopes: ScopeResolutionIndexes,
) {
  if (!def.returnType || (!def.templateConstraints && !slots.size)) return;
  const type = normalizeCppTemplateArgType(def.returnType);
  if (!cppDependentReturnType(type, slots.keys())) {
    const cv = /^(?:(?:const|volatile)\s+)*/u.exec(type)?.[0] ?? '';
    const tail = type.slice(cv.length);
    const end = tail.search(/[*&]/u);
    const base = end < 0 ? tail : tail.slice(0, end);
    if (!base || base.includes('<')) return type;
    const suffix = tail.slice(base.length);
    const lookup = callableDefinitionScopes.get(scopes.scopeTree)?.returnName;
    const resolved = !CPP_FUNDAMENTAL_POINTEE.test(base) && lookup?.(base, def, scopes);
    return [cv, resolved ? normalizeCppTemplateArgType(resolved) : base, suffix];
  }
  return Array.from(cppTemplateTokens(type), ([token, bindable]) =>
    bindable ? (slots.get(token) ?? token) : token,
  );
}

/** Parameter names can differ between a template prototype and its body.
 * Only rebind direct type slots. Keep richer substitution evidence intact. */
function callableParameters(
  def: SymbolDefinition,
  types: readonly string[],
  scopes: ScopeResolutionIndexes,
) {
  const template = def.templateConstraints as CppConstraintPayload | undefined;
  const parameters = template?.parameterListTokens
    ? valueTemplateSlots(def, template.parameterListTokens)
    : template?.templateParams?.length;
  if (
    !parameters ||
    template?.expr?.kind !== 'unknown' ||
    template.paramUnwraps ||
    template.emptyPackNeedsSelection !== undefined ||
    template.deducedPackSource !== undefined ||
    // A default can appear on just one declaration of the same function.
    def.typeParameters?.some((p) =>
      Object.keys(p).some((key) => key !== 'name' && key !== 'defaultType'),
    )
  ) {
    const slots = new Map(def.typeParameters?.map((param, i) => [param.name, i]));
    return [
      types,
      def.parameterTypeClasses,
      def.typeParameters,
      template,
      templateReturnTypeKey(def, slots, scopes),
    ];
  }
  // The constraint payload lists only type parameters. A validated value
  // parameter list also has positions for N in Array<T, N>.
  const names =
    template.parameterListTokens && def.typeParameters
      ? def.typeParameters.map((param) => param.name)
      : template.templateParams;
  const slots = new Map(names.map((name, i) => [name, i]));
  const canonical = (token: string) => slots.get(token) ?? token;
  // Defaults, including expressions such as Box<T>, can be supplied
  // by a different declaration. The default alone is not a constraint.
  const expr = { ...template.expr, defaultType: undefined };
  return [
    types.map(canonical),
    def.parameterTypeClasses?.map((shape) => ({ ...shape, base: canonical(shape.base) })),
    parameters,
    expr,
    template.constraintOrder,
    template.leadingClauseTokens?.map(canonical),
    template.trailingClause?.tokens.map(canonical),
    templateReturnTypeKey(def, slots, scopes),
  ];
}

/** Top-level parameter cv is already absent. Pointee cv, namespace,
 * internal linkage and associated constraints still distinguish candidates. */
export function callableRedeclarationSignature(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): string | undefined {
  const types = def.parameterTypes;
  if (
    def.type !== 'Function' ||
    def.ownerId !== undefined ||
    def.qualifiedName === undefined ||
    !types ||
    types.length !== def.parameterCount ||
    types.includes('')
  )
    return undefined;
  const name = def.qualifiedName.split('.').at(-1) ?? def.qualifiedName;
  const local = isFileLocal(def.filePath, name);
  const unnamed = local ? callableDefinitionIndex(scopes).unnamed.get(def.nodeId) : undefined;
  return JSON.stringify([
    local ? def.filePath : null,
    unnamed ?? def.namespacePrefix ?? '',
    def.qualifiedName,
    callableParameters(def, types, scopes),
  ]);
}

/** Accumulate defaults from visible declarations without mutating shared definitions. */
function withMergedDefaultArguments(
  chosen: SymbolDefinition,
  group: readonly SymbolDefinition[],
): SymbolDefinition {
  let required: number | undefined;
  for (const def of group) {
    if (def.requiredParameterCount === undefined) continue;
    required = Math.min(required ?? def.requiredParameterCount, def.requiredParameterCount);
  }
  return required === undefined || required === chosen.requiredParameterCount
    ? chosen
    : { ...chosen, requiredParameterCount: required };
}

type DeclarationStep = string | SymbolDefinition;
interface LookupSite {
  readonly filePath: string;
  readonly position?: SourcePosition;
}

export function comparePositions(a: SourcePosition, b: SourcePosition) {
  return a.startLine - b.startLine || a.startCol - b.startCol;
}

/** The last visible prototype depends on include order in this translation
 * unit. Follow literal includes at their source positions, including through
 * forwarding headers. A body in another file cannot make a default visible. */
export function visiblePrototypes(
  group: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
  caller: LookupSite,
): SymbolDefinition[] {
  const visible: SymbolDefinition[] = [];
  const visited = new Set<string>();
  const pending: DeclarationStep[] = [caller.filePath];
  for (let step = pending.pop(); step !== undefined; step = pending.pop()) {
    if (typeof step !== 'string') {
      visible.push(step);
      if (visible.length === group.length) break;
      continue;
    }
    if (visited.has(step)) continue;
    visited.add(step);
    const end = step === caller.filePath ? caller.position : undefined;
    const events = declarationsAndIncludes(step, group, scopes);
    for (const { at, value } of events) {
      if (!end || comparePositions(at, end) <= 0) pending.push(value);
    }
  }
  return visible;
}

function declarationsAndIncludes(
  file: string,
  group: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
) {
  const events: { at: SourcePosition; value: DeclarationStep }[] = [];
  for (const def of group) {
    if (def.filePath === file && def.declarationRange)
      events.push({ at: def.declarationRange, value: def });
  }
  const scope = scopes.moduleScopes.byFilePath.get(file);
  if (scope !== undefined) {
    for (const edge of scopes.imports.edgesAt(scope) ?? []) {
      if (edge.targetFile && edge.atRange && edge.linkStatus !== 'unresolved')
        events.push({ at: edge.atRange, value: edge.targetFile });
    }
  }
  // The pending stack consumes the earliest declaration first.
  return events.sort((a, b) => comparePositions(b.at, a.at));
}

function mergeRedeclarations(
  group: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
  caller?: LookupSite,
): readonly SymbolDefinition[] {
  if (group.length === 1) return group;
  const index = callableDefinitionIndex(scopes);
  let definition: SymbolDefinition | undefined;
  for (const def of group) {
    const anchor = definitionIdPosition(def.nodeId, def.filePath);
    if (!anchor || !index.files.has(def.filePath)) return group;
    if (!index.anchors.has(`${def.filePath}\0${anchor.line}\0${anchor.column}`)) continue;
    // Multiple bodies are distinct evidence. Never choose one by visit order.
    if (definition) return group;
    definition = def;
  }
  if (
    definition &&
    group.every((def) => def.requiredParameterCount === group[0].requiredParameterCount)
  )
    return [definition];
  const visible = caller ? visiblePrototypes(group, scopes, caller) : group;
  if (definition) return [withMergedDefaultArguments(definition, visible)];
  const chosen = visible.at(-1);
  if (!chosen || (!caller && group.some((def) => def.filePath !== chosen.filePath))) return group;
  return [withMergedDefaultArguments(chosen, visible)];
}

/** Combine visible declarations of one callable before overload ranking. */
export function collapseCppRedeclarations(
  defs: readonly SymbolDefinition[],
  scopes: ScopeResolutionIndexes,
  caller?: LookupSite,
  visible?: (def: SymbolDefinition) => boolean,
): SymbolDefinition[] {
  if (defs.length < 2) return visible ? defs.filter(visible) : [...defs];
  const groups = new Map<string | SymbolDefinition, SymbolDefinition[]>();
  for (const def of defs) {
    const key = callableRedeclarationSignature(def, scopes) ?? def;
    const group = groups.get(key);
    if (group) group.push(def);
    else groups.set(key, [def]);
  }
  if (groups.size === defs.length) return visible ? defs.filter(visible) : [...defs];
  return [...groups.values()].flatMap((group) => {
    if (visible && !group.some(visible)) return [];
    // A visible prototype can link to a unique implementation in another file.
    const merged = mergeRedeclarations(group, scopes, caller);
    if (!visible || merged.length === 1) return merged;
    // Several translation units may define the same inline function. Retry
    // with visible declarations so a local prototype and body still merge.
    const local = group.filter(visible);
    return local.length === group.length ? merged : mergeRedeclarations(local, scopes, caller);
  });
}
