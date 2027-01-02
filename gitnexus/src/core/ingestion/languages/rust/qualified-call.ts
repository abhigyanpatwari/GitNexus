/**
 * Rust module-qualified call resolution (#2730) — path resolution over the
 * module tree, the way rustc does it.
 *
 * `tools::dispatch(ctx, name)` is captured as a FREE call whose `name` is the
 * tail identifier and whose written path rides along in `site.rawQualifiedName`
 * (the same channel #1982 built for qualified inheritance bases). Without
 * consulting that path, the shared scope-chain walk resolves the bare tail and
 * binds it to whatever `dispatch` is lexically nearest — which, for the wrapper
 * idiom `fn dispatch(..) { tools::dispatch(..) }`, is the wrapper itself. The
 * real cross-module edge then does not exist and `impact` reports the callee as
 * unreached.
 *
 * The fix follows rustc's actual rule rather than a filename heuristic:
 *
 *   1. A path's leading segments name MODULES, resolved in the type namespace.
 *      A same-named `fn` lives in the value namespace and therefore can never
 *      shadow them — which is exactly the shadowing this bug was about.
 *   2. `crate::` / `self::` / `super::` are prefix transforms on the caller's
 *      own module path, not reasons to give up.
 *   3. The final segment is a MEMBER of the resolved module — looked up in that
 *      module's binding table, so `pub use` re-exports resolve like any other
 *      binding.
 *
 * The declaration tree identifies the selected source and enclosing inline
 * module, including `#[path]` remaps. When a declaration has no unique source,
 * its name still belongs to the type namespace and excludes a bare-name guess.
 * Other candidates use the file and inline identities from `module-path.ts`.
 */

import {
  makeScopeId,
  type ParsedFile,
  type Range,
  type Scope,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import type { ImportResolutionWorkspace } from '../../scope-resolution/contract/scope-resolver.js';
import { rustRestrictionAdmits, rustWildcardCollisionNamespaces } from './simple-hooks.js';
import { rustModuleLocations } from './module-tree.js';
import { rustInlineScopePath } from './module-layout.js';
import {
  rustMacroFactsOf,
  rustModuleScope,
  rustNamedImports,
  rustVisibleAliasItems,
} from './import-target.js';
import type { RustImportModule } from './inline-imports.js';
import type { RustInherentArgument } from './captures.js';
import { rustConstInteger } from './integer-literal.js';
import { permitsOverflow, type OverflowRule } from './literal-lints.js';
import {
  applyDefaults,
  argumentPattern,
  isMutableBorrow,
  parameterCounts,
  receiverMatcher,
  receiverTypeArguments,
  substitute,
  type ArgumentSite,
  type ReceiverArgument,
} from './receiver-arguments.js';
import { rustCharValue } from './string-literal.js';
import { canonicalRustIdent, unbraceArgument } from './visibility.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { perFileSet } from '../../utils/per-file-set.js';
import { isOverloadableCallable } from '../../utils/callable-labels.js';
import {
  bindsTypeParameter,
  findClassBindingInScope,
  isClassLike,
  isShapeLike,
  lookupBindingsAt,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { WorkspaceResolutionIndex } from '../../scope-resolution/workspace-index.js';
import {
  buildRustModuleIndex,
  couldNameAModule,
  moduleOfDef,
  moduleOfFile,
  resolveAnchoredModulePath,
  sameModule,
  type RustModule,
  type RustModuleIndex,
} from './module-path.js';

/**
 * Per-run memo of the crate-root index, keyed by the file set it was built from.
 * The hook is invoked per call site; rebuilding the index each time would make
 * qualified-call resolution O(sites x files).
 */
const moduleIndexFor = perFileSet(
  (allFilePaths: ReadonlySet<string>): RustModuleIndex => buildRustModuleIndex(allFilePaths),
);

type QualifiedSite = {
  readonly name: string;
  readonly atRange?: Range;
  readonly rawQualifiedName?: string;
  readonly inScope: ScopeId;
  readonly arity?: number;
  readonly argumentTypes?: readonly string[];
};

interface AliasResolution {
  readonly owner: SymbolDefinition;
  readonly alias?: SymbolDefinition;
  readonly args?: readonly ReceiverArgument[];
}

interface QualifiedFacts {
  readonly workspace: ImportResolutionWorkspace;
  readonly overflowRules: Map<string, readonly OverflowRule[]>;
  readonly declaredModules: Map<string, DeclaredTarget>;
  readonly aliasOwners: Map<string, AliasResolution | undefined>;
  readonly inherentVisibility: Map<string, Readonly<Record<string, string>>>;
  readonly specializations: Map<string, Readonly<Record<string, readonly RustInherentArgument[]>>>;
  readonly typeClaims: Set<string>;
  readonly unresolvedTraitCalls: WeakSet<QualifiedSite>;
  implementations?: TraitImplMaps;
}

interface TraitImplMaps {
  readonly ufcsImpls: Map<string, SymbolDefinition[]>;
  readonly traitImpls: Set<string>;
  readonly receiverMethods: Map<string, SymbolDefinition[]>;
  readonly defaults: Map<string, TraitDefaults>;
}

const qualifiedFacts = new WeakMap<ScopeResolutionIndexes['defs'], QualifiedFacts>();

function addImplEntry(
  map: Map<string, SymbolDefinition[]>,
  key: string,
  def: SymbolDefinition,
): void {
  const list = map.get(key);
  if (list) list.push(def);
  else map.set(key, [def]);
}

interface TraitImplementation {
  readonly receiver: string | undefined;
  readonly methods: Readonly<Record<string, string>>;
  readonly traitDef: SymbolDefinition;
  readonly argumentKey?: string;
  /** Only populated for traits with default bodies and a known list of overrides. */
  readonly overrides?: Set<string>;
}

interface TraitDefault {
  readonly method: SymbolDefinition;
  readonly mode: string | undefined;
}

interface TraitDefaults {
  readonly methods: Map<string, TraitDefault[]>;
  readonly implementations: TraitImplementation[];
}

function collectTraitDefaults(
  scope: Scope,
  mode: string | null,
  byOwner: Map<string, TraitDefaults>,
): void {
  for (const method of scope.ownedDefs) {
    if (!method.ownerId || !method.qualifiedName || method.type !== 'Method') continue;
    let owner = byOwner.get(method.ownerId);
    if (!owner) {
      owner = { methods: new Map(), implementations: [] };
      byOwner.set(method.ownerId, owner);
    }
    const name = canonicalRustIdent(tailSegment(method.qualifiedName));
    const entry = { method, mode: mode ?? undefined };
    const list = owner.methods.get(name);
    if (list) list.push(entry);
    else owner.methods.set(name, [entry]);
  }
}

function traitDefaultsByOwner(files: readonly ParsedFile[]): Map<string, TraitDefaults> {
  const byOwner = new Map<string, TraitDefaults>();
  for (const parsed of files) {
    const defaults = rustMacroFactsOf(parsed).traitDefaults;
    if (!defaults) continue;
    for (const scope of parsed.scopes) {
      if (scope.kind !== 'Function') continue;
      const { startLine, startCol } = scope.range;
      const mode = defaults[startLine + ':' + startCol];
      if (mode !== undefined) collectTraitDefaults(scope, mode, byOwner);
    }
  }
  return byOwner;
}

/** Compare trait arguments in their own scopes. A nominal type must resolve
 * to the same declaration. Never erase nested applications to a bare name. */
function traitArgumentKey(
  args: readonly string[] | undefined,
  lookup: QualifiedLookup,
): string | undefined {
  if (!args?.length) return;
  // An alias used as a trait argument carries its full application, just
  // as it does in Self. Distinct specializations can share an owner.
  const resolve = argumentResolver(lookup, false);
  const parameters = new Map<string, ReceiverArgument>();
  const keys = args.map((arg) => resolve(argumentPattern(arg, parameters)));
  if (!keys.includes(undefined)) return JSON.stringify(keys);
}

/** Resolve the nominal path in its own module, retaining all borrows.
 * Lifetimes do not distinguish impls, but &T and &mut T can implement
 * the same trait independently of T. */
function qualifiedReceiver(type: string, lookup: QualifiedLookup): string | undefined {
  let prefix = '';
  let path = type.trim();
  while (path.startsWith('&')) {
    path = path
      .slice(1)
      .trimStart()
      .replace(/^'[_\p{XID_Start}][_\p{XID_Continue}]*/u, '')
      .trimStart();
    const mutable = isMutableBorrow(path);
    if (mutable) path = path.slice(3).trimStart();
    prefix += mutable ? '&mut ' : '&';
  }
  const selected = lookupTypePath(path, lookup);
  const owner = concreteOwner(selected, lookup);
  if (!owner || !selected) return;
  const key = prefix + owner.nodeId;
  const alias = qualifiedFacts.get(lookup.scopes.defs)?.aliasOwners.get(selected.nodeId);
  if (!path.includes('<') && !alias?.args?.length && !owner.typeParameters?.length) return key;
  // Use the same substitutions on both sides of trait dispatch, including
  // a fixed application hidden behind a bare alias such as ByteSlot.
  const args = receiverArguments(path, owner, alias, false);
  if (!args.length) return;
  const resolve = argumentResolver(lookup, false);
  const keys = args.map((arg, i) => resolve(arg, owner.typeParameters?.[i]?.bound));
  if (keys.includes(undefined)) return;
  return key + '<' + JSON.stringify(keys) + '>';
}

function traitImplementations(
  parsed: ParsedFile,
  lookup: QualifiedLookup,
  defaults: ReadonlyMap<string, TraitDefaults>,
) {
  const implementations = new Map<ScopeId, TraitImplementation>();
  const receivers = rustMacroFactsOf(parsed).traitReceivers;
  if (!receivers) return implementations;
  for (const scope of parsed.scopes) {
    if (scope.kind !== 'Class') continue;
    const { startLine, startCol } = scope.range;
    const impl = receivers[startLine + ':' + startCol];
    if (!impl) continue;
    const site = { inScope: scope.id, name: impl.trait };
    const declaration = { ...lookup, callerParsed: parsed, site };
    const receiver = qualifiedReceiver(impl.type, declaration);
    const traitDef = resolveUfcsTypeOwner(impl.trait, declaration);
    if (!traitDef) continue;
    const inherited = defaults.get(traitDef.nodeId);
    const entry: TraitImplementation = {
      receiver,
      methods: impl.methods,
      traitDef,
      overrides: inherited && !impl.unknownOverrides ? new Set() : undefined,
      argumentKey: traitArgumentKey(typeApplicationArguments(impl.trait), declaration),
    };
    implementations.set(scope.id, entry);
    inherited?.implementations.push(entry);
  }
  return implementations;
}

/** Explicit UFCS names Self. An inferred call supplies the complete
 * receiver parameter, which can reborrow &mut T as &T for an &self method. */
function indexTraitMethod(
  facts: TraitImplMaps,
  { receiver, traitDef, argumentKey }: TraitImplementation,
  name: string,
  method: SymbolDefinition,
  mode: string | undefined,
): void {
  const traitMethod = traitDef.nodeId + '\0' + name;
  facts.traitImpls.add(traitMethod);
  // An unproven receiver still rules out a fallback to the signature.
  if (!receiver) return;
  const base = receiver + '\0' + traitMethod;
  for (const key of argumentKey ? [base, base + '\0' + argumentKey] : [base]) {
    addImplEntry(facts.ufcsImpls, key, method);
    if (mode === undefined) continue;
    addImplEntry(facts.receiverMethods, mode + key, method);
    if (mode === '&') addImplEntry(facts.receiverMethods, '&mut ' + key, method);
  }
}

function indexImplMethods(scope: Scope, impl: TraitImplementation, facts: TraitImplMaps): void {
  const { startLine, startCol } = scope.range;
  const mode = impl.methods[startLine + ':' + startCol];
  for (const method of scope.ownedDefs) {
    if (!method.qualifiedName || !isOverloadableCallable(method.type)) continue;
    const name = canonicalRustIdent(tailSegment(method.qualifiedName));
    if (!name) continue;
    impl.overrides?.add(name);
    indexTraitMethod(facts, impl, name, method, mode);
  }
}

/** Expand only a requested default, once per trait and method. An unused
 * body should not multiply the two dispatch indexes by the impl count. */
function indexInheritedMethods(
  facts: TraitImplMaps,
  trait: SymbolDefinition | undefined,
  name: string,
): void {
  if (!trait) return;
  const owner = facts.defaults.get(trait.nodeId);
  if (!owner?.implementations.length) return;
  const bodies = owner.methods.get(name);
  if (!bodies) return;
  owner.methods.delete(name);
  if (!owner.methods.size) facts.defaults.delete(trait.nodeId);
  facts.traitImpls.add(trait.nodeId + '\0' + name);
  for (const impl of owner.implementations) {
    // A macro can supply an override absent from the source.
    if (!impl.overrides || impl.overrides.has(name)) continue;
    for (const { method, mode } of bodies) indexTraitMethod(facts, impl, name, method, mode);
  }
}

function populateTraitImplMaps(
  parsedFiles: readonly ParsedFile[],
  lookup: QualifiedLookup,
): TraitImplMaps {
  const facts: TraitImplMaps = {
    ufcsImpls: new Map(),
    traitImpls: new Set(),
    receiverMethods: new Map(),
    defaults: traitDefaultsByOwner(parsedFiles),
  };
  for (const parsed of parsedFiles) {
    const implementations = traitImplementations(parsed, lookup, facts.defaults);
    if (!implementations.size) continue;
    for (const scope of parsed.scopes) {
      if (scope.kind !== 'Function' || scope.parent === null) continue;
      const impl = implementations.get(scope.parent);
      if (impl) indexImplMethods(scope, impl, facts);
    }
  }
  return facts;
}

export function prepareRustQualifiedCalls(
  parsedFiles: readonly ParsedFile[],
  scopes: ScopeResolutionIndexes,
  resolutionConfig: unknown,
): ImportResolutionWorkspace {
  const allFilePaths = new Set<string>();
  const overflowRules = new Map<string, readonly OverflowRule[]>();
  const inherentVisibility = new Map<string, Readonly<Record<string, string>>>();
  const specializations = new Map<
    string,
    Readonly<Record<string, readonly RustInherentArgument[]>>
  >();
  for (const file of parsedFiles) {
    allFilePaths.add(file.filePath);
    const facts = rustMacroFactsOf(file);
    if (facts.overflowRules) overflowRules.set(file.filePath, facts.overflowRules);
    if (facts.inherentVisibility) inherentVisibility.set(file.filePath, facts.inherentVisibility);
    if (facts.inherentSpecializations)
      specializations.set(file.filePath, facts.inherentSpecializations);
  }
  const workspace = { parsedFiles, allFilePaths, resolutionConfig };
  qualifiedFacts.set(scopes.defs, {
    workspace,
    overflowRules,
    inherentVisibility,
    specializations,
    declaredModules: new Map(),
    aliasOwners: new Map(),
    typeClaims: new Set(),
    unresolvedTraitCalls: new WeakSet(),
  });
  return workspace;
}

/** The inputs of import resolution the pipeline gave the provider for this workspace. */
export function rustImportWorkspaceOf(
  scopes: ScopeResolutionIndexes,
): ImportResolutionWorkspace | undefined {
  return qualifiedFacts.get(scopes.defs)?.workspace;
}

/** A claim in the type namespace (including a declared module) excludes an
 * unrelated function selected by its bare name. */
export function rustQualifiedPathClaimsType(
  scopes: ScopeResolutionIndexes | undefined,
  inScope: ScopeId | undefined,
  path: string,
): boolean {
  return (
    scopes !== undefined &&
    inScope !== undefined &&
    qualifiedFacts.get(scopes.defs)?.typeClaims.has(inScope + '\0' + path) === true
  );
}

function claimType(scopes: ScopeResolutionIndexes, site: QualifiedSite): void {
  qualifiedFacts.get(scopes.defs)?.typeClaims.add(site.inScope + '\0' + site.rawQualifiedName);
}

/** Neither a local impl nor a global name guess can repair a rejected path. */
function rejectQualifiedCall({ site, scopes }: Pick<QualifiedLookup, 'site' | 'scopes'>): null {
  claimType(scopes, site);
  qualifiedFacts.get(scopes.defs)?.unresolvedTraitCalls.add(site);
  return null;
}

/** The local fallback can also see impl items by their bare name. Only
 * reject the individual call that lacked evidence for a concrete impl. */
export function rustTraitCallRejection(
  site: QualifiedSite,
  scopes: ScopeResolutionIndexes,
): 'unknown' | undefined {
  if (qualifiedFacts.get(scopes.defs)?.unresolvedTraitCalls.has(site)) return 'unknown';
}

/** Raw and canonical spellings address the same Rust identifier. */
function* rustIdentVariants(name: string): Generator<string> {
  const canonical = canonicalRustIdent(name);
  yield canonical;
  yield `r#${canonical}`;
}

function lookupRustNameClaim(
  inScope: ScopeId,
  name: string,
  scopes: ScopeResolutionIndexes,
  options: { readonly purpose: 'type' | 'value' },
) {
  const canonical = canonicalRustIdent(name);
  const primary = lookupNameClaim(inScope, canonical, scopes, options);
  if (
    primary.status !== 'absent' ||
    primary.bindings.length > 0 ||
    primary.imports.length > 0 ||
    primary.claims.length > 0
  ) {
    return primary;
  }
  return lookupNameClaim(inScope, `r#${canonical}`, scopes, options);
}

/** What path resolution reads off the calling file. */
type RustCaller = Pick<ParsedFile, 'filePath' | 'moduleScope'>;

/** The callee name ending a `::` path (`make` in `crate::modx::make`). */
const RUST_PATH_TAIL_RE = /::\s*((?:r#)?[_\p{XID_Start}][\p{XID_Continue}]*)\s*$/u;

/**
 * `ScopeResolver.resolveQualifiedCallee`: the function a callee path names
 * (`rp::make` in `let x = rp::make()` or `rp::make().m()`), resolved over the
 * module tree exactly like the free call itself, so the call's type and its
 * CALLS edge cannot disagree (#3498). A type-qualified path (`Foo::new`)
 * names the type's associated fn (`findAssociatedFn`).
 */
export function resolveRustQualifiedCallee(
  calleeText: string,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  workspaceIndex: WorkspaceResolutionIndex,
  allFilePaths: ReadonlySet<string>,
): SymbolDefinition | undefined {
  const rawName = RUST_PATH_TAIL_RE.exec(calleeText)?.[1];
  const name = rawName === undefined ? undefined : canonicalRustIdent(rawName);
  if (name === undefined) return undefined;
  const filePath = scopes.scopeTree.getScope(inScope)?.filePath;
  if (filePath === undefined) return undefined;
  const moduleScope = workspaceIndex.moduleScopeByFile.get(filePath);
  if (moduleScope === undefined) return undefined;
  return resolveRustQualifiedFreeCall(
    { name, rawQualifiedName: calleeText, inScope },
    { filePath, moduleScope: moduleScope.id },
    scopes,
    workspaceIndex,
    allFilePaths,
  );
}

/** Split only the outer `as` in a fully qualified path. Nested type
 * arguments can contain their own associated type projections. */
function ufcsQualifier(text: string): { receiver: string; trait: string } | undefined {
  if (!text.startsWith('<') || !text.endsWith('>')) return;
  let depth = 0;
  for (let i = 1; i < text.length - 1; i++) {
    if (text[i] === '<') depth++;
    else if (text[i] === '>' && text[i - 1] !== '-') depth--;
    else if (
      depth === 0 &&
      text.startsWith('as', i) &&
      /\s/u.test(text[i - 1]) &&
      /\s/u.test(text[i + 2])
    ) {
      const receiver = text.slice(1, i).trim();
      const trait = text.slice(i + 2, -1).trim();
      if (receiver && trait) return { receiver, trait };
    }
  }
}

function stripBalancedGenerics(expr: string): string {
  let out = '';
  let depth = 0;
  for (const ch of expr) {
    if (ch === '<') {
      depth++;
    } else if (ch === '>') {
      if (depth > 0) depth--;
      else out += ch;
    } else if (depth === 0) {
      out += ch;
    }
  }
  return out.trim();
}

function parseRustTypePath(expr: string): { modules: string[]; tail: string } {
  const modules = stripBalancedGenerics(expr)
    .split('::')
    .map((part) => canonicalRustIdent(part.trim()));
  const tail = modules.pop() ?? '';
  return { modules, tail };
}

/** Resolve a path in the type namespace. A written module path rules out
 * both a same-tailed lexical binding and a workspace-wide bare name guess. */
function resolveUfcsTypeOwner(expr: string, lookup: QualifiedLookup): SymbolDefinition | undefined {
  return concreteOwner(lookupTypePath(expr, lookup), lookup);
}

/** Import edges can select one of several declarations. Require a unique
 * type on the module's visible surface, even if a value has the same name. */
function visibleAliasBinding(
  at: RustImportModule,
  name: string,
  { scopes, callerParsed, site }: QualifiedLookup,
): SymbolDefinition | undefined {
  const workspace = rustImportWorkspaceOf(scopes);
  if (!workspace) return undefined;
  const items = rustVisibleAliasItems(at, name, callerParsed.filePath, site.inScope, workspace);
  let unique: SymbolDefinition | undefined;
  for (const def of items) {
    if (!isShapeLike(def.type)) continue;
    if (unique && unique.nodeId !== def.nodeId) return undefined;
    unique = def;
  }
  return unique;
}

/** A named import can carry just one target even when its defining
 * scope contains duplicate declarations (E0428). */
function isUniqueAlias(
  alias: SymbolDefinition,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
): boolean {
  const parent = scopes.scopeTree.getScope(inScope)?.parent;
  const outer = parent && scopes.scopeTree.getScope(parent);
  if (!outer || !alias.qualifiedName) return false;
  for (const key of rustIdentVariants(tailSegment(alias.qualifiedName))) {
    if (
      outer.bindings
        .get(key)
        ?.some(({ def }) => def.type === 'TypeAlias' && def.nodeId !== alias.nodeId)
    )
      return false;
  }
  return true;
}

/** A type alias is transparent. Follow only nominal paths, in the scope
 * of the alias rather than that of the use. Never guess a type argument. */
function aliasTarget(
  alias: SymbolDefinition,
  lookup: QualifiedLookup,
): SymbolDefinition | undefined {
  const { declaredType, declarationRange: range, filePath } = alias;
  if (!declaredType || !range) return undefined;
  // Only a balanced application at the end can be removed. In particular
  // the separators inside Item<other::Type> are not part of the owner path.
  const open = declaredType.indexOf('<');
  if (open >= 0 && !typeApplicationArguments(declaredType)) return;
  const nominal = open < 0 ? declaredType : declaredType.slice(0, open).trimEnd();
  const parts = nominal.split('::').map((s) => s.trim());
  if (!parts.every((part) => /^(?:r#)?[_\p{XID_Start}]\p{XID_Continue}*$/u.test(part)))
    return undefined;
  const moduleScope = lookup.workspaceIndex.moduleScopeByFile.get(filePath);
  const inScope = makeScopeId({ filePath, range, kind: 'Block' });
  if (!moduleScope || !isUniqueAlias(alias, inScope, lookup.scopes)) return undefined;
  if (bindsTypeParameter(inScope, parts[0], lookup.scopes)) return undefined;
  const declaration = {
    ...lookup,
    callerParsed: { filePath, moduleScope: moduleScope.id },
    site: { inScope, name: declaredType },
  };
  return aliasPath(nominal, declaration, parts);
}

/** A qualified argument can name a re-export on the visible module
 * surface, even when that module declares no type with this name. */
function aliasPath(
  nominal: string,
  lookup: QualifiedLookup,
  parts = nominal.split('::').map((part) => part.trim()),
): SymbolDefinition | undefined {
  const workspace = rustImportWorkspaceOf(lookup.scopes);
  if (workspace && parts.length > 1) {
    const inline = rustInlineScopePath(lookup.site.inScope, workspace.parsedFiles);
    const path = parts.slice(0, -1).map(canonicalRustIdent);
    const parents = rustModuleLocations(
      lookup.callerParsed.filePath,
      inline,
      path,
      false,
      workspace,
    );
    if (parents?.length) {
      const first = parents[0];
      if (!parents.every((at) => at.file === first.file && at.module === first.module)) return;
      const name = parts.at(-1);
      if (!name) return;
      return visibleAliasBinding(first, name, lookup);
    }
  }
  return lookupTypePath(nominal, lookup);
}

/** Compose substitutions at the declaration, including defaults on an
 * intermediate alias. The call supplies only the outer alias's arguments. */
function applyAlias(alias: SymbolDefinition, target: AliasResolution): AliasResolution {
  const written = receiverTypeArguments(alias.declaredType ?? '') ?? [];
  const parameters = new Map(alias.typeParameters?.map((param, i) => [param.name, { head: i }]));
  const supplied = applyDefaults(
    target.alias ?? target.owner,
    written.map((text) => argumentPattern(text, parameters, alias)),
  );
  return {
    owner: target.owner,
    alias,
    args: target.args ? substitute(target.args, supplied) : supplied,
  };
}

/** Memoize each chain once per resolution pass. A provisional miss
 * terminates cycles without recursion, including across files. */
function concreteOwner(
  owner: SymbolDefinition | undefined,
  lookup: QualifiedLookup,
): SymbolDefinition | undefined {
  if (owner?.type !== 'TypeAlias') return owner;
  const facts = qualifiedFacts.get(lookup.scopes.defs);
  if (!facts) return undefined;
  const cache = facts.aliasOwners;
  const chain: SymbolDefinition[] = [];
  while (owner?.type === 'TypeAlias' && !cache.has(owner.nodeId)) {
    cache.set(owner.nodeId, undefined);
    chain.push(owner);
    owner = aliasTarget(owner, lookup);
  }
  let resolution = owner?.type === 'TypeAlias' ? cache.get(owner.nodeId) : owner && { owner };
  for (const alias of chain.reverse()) {
    if (resolution) resolution = applyAlias(alias, resolution);
    cache.set(alias.nodeId, resolution);
  }
  return resolution?.owner;
}

function lookupTypePath(expr: string, lookup: QualifiedLookup): SymbolDefinition | undefined {
  const { site, scopes, callerParsed, workspaceIndex, index } = lookup;
  const { modules, tail } = parseRustTypePath(expr);
  if (!tail || modules.includes('')) return undefined;
  if (modules.length === 0) return lexicalTypeOwner(tail, site.inScope, scopes);

  const caller = callerModuleOf(callerParsed, site.inScope, scopes, index);
  if (!caller) return undefined;
  const anchored = resolveAnchoredModulePath(modules, caller);
  if (!anchored) return undefined;

  for (const target of candidateModules(anchored, modules, caller, lookup)) {
    const location = declaredModule(target, lookup);
    if (location === null) return undefined;
    const selected = location ?? target;
    if ('importedType' in selected) return undefined;
    const owner = findMemberInModule(selected, tail, scopes, workspaceIndex, index, isShapeLike);
    if (owner) return owner;
  }
  return undefined;
}

function uniqueTraitImpl(
  implementations: ReadonlyMap<string, readonly SymbolDefinition[]>,
  receiver: string | undefined,
  trait: SymbolDefinition | undefined,
  lookup: QualifiedLookup,
  writtenTrait: string,
): SymbolDefinition | undefined {
  if (!receiver || !trait) return undefined;
  const name = canonicalRustIdent(lookup.site.name);
  let key = `${receiver}\0${trait.nodeId}\0${name}`;
  if (writtenTrait.includes('<')) {
    // Never fall back to a unique implementation of a different instantiation.
    const args = traitArgumentKey(typeApplicationArguments(writtenTrait), lookup);
    if (!args) return;
    key += '\0' + args;
  }
  const matches = implementations.get(key);
  return matches?.length === 1 ? matches[0] : undefined;
}

function resolveUfcsOrTraitImpl(
  qualifier: string | SymbolDefinition,
  lookup: QualifiedLookup,
): SymbolDefinition | null | undefined {
  const { site, scopes } = lookup;
  const prepared = qualifiedFacts.get(scopes.defs);
  if (!prepared) return undefined;
  // Resolving a qualified trait in an impl requires the same workspace
  // index as the call. It first becomes available after sibling preparation.
  prepared.implementations ??= populateTraitImplMaps(prepared.workspace.parsedFiles, lookup);
  const facts = prepared.implementations;
  const name = canonicalRustIdent(site.name);

  const ufcs = typeof qualifier === 'string' && ufcsQualifier(qualifier);
  if (ufcs) {
    const trait = resolveUfcsTypeOwner(ufcs.trait, lookup);
    indexInheritedMethods(facts, trait, name);
    const target = uniqueTraitImpl(
      facts.ufcsImpls,
      qualifiedReceiver(ufcs.receiver, lookup),
      trait,
      lookup,
      ufcs.trait,
    );
    return target ?? rejectQualifiedCall(lookup);
  }

  // A module path already selected its owner. Repeating a lexical lookup
  // for the tail could substitute a different trait with the same name.
  const selected =
    typeof qualifier === 'string' ? lexicalTypeOwner(qualifier, site.inScope, scopes) : qualifier;
  if (!selected) return undefined;
  const owner = concreteOwner(selected, lookup);
  if (!owner) return rejectQualifiedCall(lookup);
  if (owner.type !== 'Trait' && owner.type !== 'Interface')
    return associatedMember(owner, lookup, prepared.aliasOwners.get(selected.nodeId)) ?? null;
  indexInheritedMethods(facts, owner, name);
  if (!facts.traitImpls.has(owner.nodeId + '\0' + name))
    return associatedMember(owner, lookup) ?? null;

  // Method arity omits self. An associated function's first ordinary
  // parameter cannot disambiguate two implementations of the trait.
  const type = site.argumentTypes?.[0];
  if (type && site.arity !== undefined) {
    const target = uniqueTraitImpl(
      facts.receiverMethods,
      qualifiedReceiver(type, lookup),
      owner,
      lookup,
      lookup.writtenOwner,
    );
    if (target?.parameterCount === site.arity - 1) return target;
  }
  // An impl count alone cannot determine Self for Trait::make() (E0790).
  return rejectQualifiedCall(lookup);
}

export function resolveRustQualifiedFreeCall(
  site: QualifiedSite,
  callerParsed: RustCaller,
  scopes: ScopeResolutionIndexes,
  workspaceIndex: WorkspaceResolutionIndex,
  allFilePaths: ReadonlySet<string>,
): SymbolDefinition | undefined {
  const raw = site.rawQualifiedName;
  if (raw === undefined) return undefined;

  // A leading `::` anchors at the EXTERN PRELUDE — `::tools::dispatch()` names
  // the crate `tools`, not a module of this one. Extern crates are outside the
  // workspace module tree, so the honest answer is to refuse. Filtering the empty
  // first segment out instead silently reinterpreted the path as relative and
  // resolved it against a local module of the same name.
  if (raw.trimStart().startsWith('::')) return undefined;

  const separator = raw.lastIndexOf('::');
  if (separator < 0) return;
  const writtenOwner = raw.slice(0, separator).trim();
  const index = moduleIndexFor(allFilePaths);
  const lookup = { site, callerParsed, scopes, workspaceIndex, index, writtenOwner };
  // Inside <Type as Trait> either side may contain its own :: separators.
  if (writtenOwner.startsWith('<'))
    return resolveUfcsOrTraitImpl(writtenOwner, lookup) ?? undefined;
  // A turbofish can contain module separators. Resolve the owner path
  // separately and retain its arguments for trait implementation lookup.
  const path = writtenOwner.endsWith('>') ? writtenOwner.split('<', 1)[0] : writtenOwner;
  const qualifier = path
    .split('::')
    .map((s) => canonicalRustIdent(s.trim()))
    .filter((s) => s.length > 0);
  if (qualifier.length === 0) return undefined;
  if (qualifier.length === 1) {
    const resolved = resolveUfcsOrTraitImpl(qualifier[0]!, lookup);
    if (resolved !== undefined) return resolved ?? undefined;
  }
  return resolveQualifiedModuleCall(qualifier, lookup);
}

function resolveQualifiedModuleCall(
  qualifier: readonly string[],
  lookup: QualifiedLookup,
): SymbolDefinition | undefined {
  const { site, callerParsed, scopes, workspaceIndex, index } = lookup;
  // Cheap rejection before the candidate SEARCH. The capture that carries
  // `rawQualifiedName` matches every `scoped_identifier` callee, so this hook is
  // reached by `Vec::new()`, `String::from()`, `Self::method()` and every other
  // type-qualified call — the overwhelming majority of `::` calls in real Rust,
  // none of which name a module. Letting those through meant each one paid a
  // same-name-bucket scan plus a walk of every module scope in the workspace
  // before returning undefined (#2741 review).
  //
  // `passIndexFor` is not free on its FIRST call in a pass — it walks the def
  // index once — so this is not "before any index work", as an earlier version of
  // this comment claimed. It is memoized per resolution pass on a WeakMap, over
  // structures already resident in memory, and every later site here is a set
  // lookup. What the filter still buys is skipping the per-site candidate search,
  // which is the part that scales with the workspace.
  const pass = passIndexFor(workspaceIndex, index, scopes);
  // Only the head is searchable here. After a crate/self/super anchor,
  // the next segment may be an alias bound in the named module.
  const modulePath = qualifier.length > 1 ? qualifier.slice(0, 1) : qualifier;
  if (
    !couldNameAModule(modulePath, pass.knownModuleNames) &&
    importedModulesNamed(qualifier[0], scopes, workspaceIndex, index, site).next().done === true
  ) {
    return undefined;
  }

  const callerModule = callerModuleOf(callerParsed, site.inScope, scopes, index);
  if (callerModule === undefined) {
    // A custom entry point (e.g. examples/demo.rs) has no conventional
    // crate directory. Its declared modules can still rule out a global
    // name guess when the compiler rejects the path.
    const anchored = ['self', 'super', 'crate', '$crate'].includes(qualifier[0]);
    const declaredPath = anchored ? qualifier : ['self', ...qualifier];
    if (declaredModule({ declaredPath }, lookup) === null) rejectQualifiedCall(lookup);
    return undefined;
  }

  const anchored = resolveAnchoredModulePath(qualifier, callerModule);
  if (anchored === undefined) return undefined;

  for (const targetModule of candidateModules(anchored, qualifier, callerModule, lookup)) {
    const member = qualifiedModuleMember(targetModule, qualifier.length > 1, lookup);
    if (member !== undefined) return member ?? undefined;
  }
  return undefined;
}

interface QualifiedLookup {
  readonly site: QualifiedSite;
  readonly writtenOwner: string;
  readonly callerParsed: RustCaller;
  readonly scopes: ScopeResolutionIndexes;
  readonly workspaceIndex: WorkspaceResolutionIndex;
  readonly index: RustModuleIndex;
}

/** A child declared in the selected logical module can live in another
 * file through a path attribute. A declaration with zero or conflicting
 * targets still owns its name (including the E0761 case). */
interface DeclaredCandidate extends RustModule {
  readonly declaredPath?: readonly string[];
  /** A unique declaration distinguishes x.rs from x/mod.rs even though
   * both have the same module segments in the layout index. */
  readonly declaredFile?: string;
}

interface ImportedType {
  readonly importedType: SymbolDefinition;
  readonly parent: RustImportModule;
  readonly name: string;
}

type DeclaredTarget = DeclaredCandidate | ImportedType | null | undefined;

type ModuleLocations = NonNullable<ReturnType<typeof rustModuleLocations>>;

/** Without Cargo, opposite cfg branches can select the same file through
 * different paths. Retain both bases for any subsequent child lookup. */
function matchingChildren(entries: ModuleLocations, first: ModuleLocations[number]): boolean {
  if (entries.length === 2) {
    const [a, b] = entries;
    if (!a.cfg || !b.cfg || (a.cfg !== '(not' + b.cfg + ')' && b.cfg !== '(not' + a.cfg + ')'))
      return false;
  } else if (entries.length !== 1) return false;
  return entries.every(
    (at) => !at.conflicting && at.file === first.file && at.module === first.module,
  );
}

/** A file can belong to several crate roots. Keep every occurrence until
 * the path is complete, refusing a disagreement at any step. */
function declaredChildren(
  parents: ModuleLocations,
  name: string,
  files: ReadonlySet<string>,
): ModuleLocations | null | undefined {
  const children = parents[0].children.get(name);
  if (!children) return parents.some((at) => at.children.has(name)) ? null : undefined;
  const first = children[0];
  if (!first || first.conflicting || !files.has(first.file)) return null;
  if (parents.length === 1 && children.length === 1) return children;
  const next = [];
  for (const at of parents) {
    const entries = at.children.get(name);
    if (!entries || !matchingChildren(entries, first)) return null;
    next.push(...entries);
  }
  return next;
}

/** Follow a module use from the scope that wrote it, with visibility
 * checked from the caller. Keep the inline path as well as the file. */
function importedLocations(
  parent: RustImportModule,
  scope: Scope,
  name: string,
  { callerParsed, site }: QualifiedLookup,
  workspace: ImportResolutionWorkspace,
): ModuleLocations | null | undefined {
  const sources = rustNamedImports(scope.id, name, workspace);
  if (!sources) return;
  if (sources.length !== 1) return null;
  const source = sources[0];
  if (
    !rustRestrictionAdmits(
      source.restrictedVisibility,
      parent.file,
      callerParsed.filePath,
      workspace,
      site.inScope,
    )
  )
    return null;
  const path = source.targetRaw.split('::').filter(Boolean).map(canonicalRustIdent);
  const locations = rustModuleLocations(
    parent.file,
    parent.module,
    path,
    source.targetRaw.startsWith('::'),
    workspace,
  );
  if (!locations?.length) return;
  const first = locations[0];
  return locations.every(
    (at) => !at.conflicting && at.file === first.file && at.module === first.module,
  )
    ? locations
    : null;
}

/** Through a chain of re-exports the written path can end in another
 * alias. The linked namespace names the declaration in its own file. */
function moduleAliasLocations(
  def: SymbolDefinition,
  target: DeclaredCandidate | undefined,
  workspace: ImportResolutionWorkspace,
): { readonly locations: ModuleLocations } | DeclaredCandidate | null {
  if (!target) return null;
  const name = target.segments.at(-1);
  if (!name) return target;
  const inline = def.namespacePrefix?.replaceAll('.', '::') ?? '';
  const parents = rustModuleLocations(def.filePath, inline, ['self'], false, workspace);
  if (!parents?.length) return target;
  const locations = declaredChildren(parents, name, workspace.allFilePaths);
  if (locations === null) return null;
  return locations ? { locations } : target;
}

/** An anchored alias belongs to the named parent. A local use in the
 * calling function must not shadow that parent's declaration. */
function declaredImport(
  parents: readonly RustImportModule[],
  name: string,
  lookup: QualifiedLookup,
  workspace: ImportResolutionWorkspace,
): DeclaredTarget | { readonly locations: ModuleLocations } {
  const parent = parents[0];
  if (!parents.every((at) => at.file === parent.file && at.module === parent.module))
    return undefined;
  const scope = rustModuleScope(parent, workspace.parsedFiles);
  if (!scope) return undefined;
  const { scopes, workspaceIndex, index } = lookup;
  const claim = lookupRustNameClaim(scope.id, name, scopes, { purpose: 'type' });
  if (claim.scope?.id === scope.id) {
    if (claim.status === 'blocked' && claim.imports.length === 0) return null;
    const alias = claim.bindings.find(({ def }) => def.type === 'TypeAlias');
    if (alias) return { importedType: alias.def, parent, name };
  }
  const locations = importedLocations(parent, scope, name, lookup, workspace);
  if (locations === null) return null;
  if (locations) return { locations };
  const { imports } = claim;
  if (imports.length !== 1 || !scopes.imports.edgesAt(scope.id)?.includes(imports[0]))
    return undefined;
  const edge = imports[0];
  const def = edge.targetDefId === undefined ? undefined : scopes.defs.get(edge.targetDefId);
  if (def && isShapeLike(def.type)) return { importedType: def, parent, name };
  const target = moduleOfImport(edge, scopes, workspaceIndex, index);
  if (def?.type === 'Namespace') return moduleAliasLocations(def, target, workspace);
  return target ?? null;
}

function declaredStep(
  parents: ModuleLocations,
  name: string,
  lookup: QualifiedLookup,
  workspace: ImportResolutionWorkspace,
): ReturnType<typeof declaredImport> {
  const children = declaredChildren(parents, name, workspace.allFilePaths);
  if (children === undefined) return declaredImport(parents, name, lookup, workspace);
  return children && { locations: children };
}

function declaredModuleTarget(
  file: string,
  segments: readonly string[],
  inline: string,
  lookup: QualifiedLookup,
  workspace: ImportResolutionWorkspace,
): DeclaredTarget {
  let start = 1;
  while (segments[start] === 'super') start++;
  if (start === segments.length) return undefined;
  let parents = rustModuleLocations(file, inline, segments.slice(0, start), false, workspace);
  for (let i = start; i < segments.length && parents?.length; i++) {
    const via = declaredStep(parents, segments[i], lookup, workspace);
    if (via === null) return null;
    if (via === undefined) return;
    if ('locations' in via) {
      parents = via.locations;
      continue;
    }
    if (i === segments.length - 1) return via;
    if ('importedType' in via || !via.declaredFile) return undefined;
    parents = rustModuleLocations(via.declaredFile, '', ['self'], false, workspace);
  }
  return asDeclaredModule(parents?.[0], lookup.index);
}

function asDeclaredModule(
  first: RustImportModule | undefined,
  index: RustModuleIndex,
): DeclaredCandidate | undefined {
  if (!first) return undefined;
  const target = moduleOfDef(first.file, first.module.replaceAll('::', '.'), index);
  return target && { ...target, declaredFile: first.file };
}

function declaredModule(
  target: Pick<DeclaredCandidate, 'declaredPath' | 'declaredFile'>,
  lookup: QualifiedLookup,
): DeclaredTarget {
  const facts = qualifiedFacts.get(lookup.scopes.defs);
  const segments = target.declaredPath;
  if (!facts || !segments || segments.length < 2) return undefined;
  // A file import starts lookup in the selected file. Following the file
  // stem would lose both the alias and subsequent #[path] overrides.
  const caller = lookup.callerParsed.filePath;
  const viewer = rustInlineScopePath(lookup.site.inScope, facts.workspace.parsedFiles);
  const file = target.declaredFile ?? caller;
  const inline = target.declaredFile ? '' : viewer;
  const key = [caller, viewer, target.declaredFile ?? '', ...segments].join('\0');
  if (!facts.declaredModules.has(key)) {
    facts.declaredModules.set(
      key,
      declaredModuleTarget(file, segments, inline, lookup, facts.workspace),
    );
  }
  return facts.declaredModules.get(key);
}

/** The same cached import may be visible to only some of its callers. */
function importedTypeMember(
  { importedType, parent, name }: ImportedType,
  lookup: QualifiedLookup,
): SymbolDefinition | null {
  const visible = visibleAliasBinding(parent, name, lookup);
  if (visible?.nodeId !== importedType.nodeId) return rejectQualifiedCall(lookup);
  return resolveUfcsOrTraitImpl(importedType, lookup) ?? null;
}

/** Null means the written path selected a module or type without a callable target. */
function qualifiedModuleMember(
  targetModule: DeclaredCandidate,
  hasTypeQualifier: boolean,
  lookup: QualifiedLookup,
): SymbolDefinition | null | undefined {
  const { scopes, workspaceIndex, index } = lookup;
  const location = declaredModule(targetModule, lookup);
  if (location === null) return rejectQualifiedCall(lookup);
  const selected = location ?? targetModule;
  if ('importedType' in selected) return importedTypeMember(selected, lookup);
  targetModule = selected;
  const typeName = targetModule.segments.at(-1);
  if (location === undefined && hasTypeQualifier && typeName !== undefined) {
    const parentPath = targetModule.declaredPath?.slice(0, -1);
    const declaredParent =
      parentPath !== undefined && parentPath.length >= 2
        ? declaredModule({ ...targetModule, declaredPath: parentPath }, lookup)
        : undefined;
    const parent = declaredParent ?? {
      ...targetModule,
      segments: targetModule.segments.slice(0, -1),
    };
    if (declaredParent === null || 'importedType' in parent) return rejectQualifiedCall(lookup);
    const owner = findMemberInModule(parent, typeName, scopes, workspaceIndex, index, isShapeLike);
    if (owner !== undefined) return resolveUfcsOrTraitImpl(owner, lookup) ?? null;
  }

  return moduleValueMember(targetModule, lookup);
}

/** Functions and tuple struct constructors occupy the value namespace. */
function moduleValueMember(
  targetModule: DeclaredCandidate,
  { site, callerParsed, scopes, workspaceIndex, index }: QualifiedLookup,
): SymbolDefinition | null | undefined {
  const memberName = canonicalRustIdent(site.name);
  const fn =
    findMemberInModule(targetModule, memberName, scopes, workspaceIndex, index) ??
    findReexportedMember(targetModule, memberName, scopes, workspaceIndex, index);
  if (fn !== undefined) return fn;
  const type = findMemberInModule(
    targetModule,
    memberName,
    scopes,
    workspaceIndex,
    index,
    isClassLike,
  );
  // A braced struct can coexist with a re-exported function of the same name.
  if (type?.type !== 'Struct' || type.typeNamespaceOnly) return undefined;
  const workspace = qualifiedFacts.get(scopes.defs)?.workspace;
  if (
    workspace !== undefined &&
    type.tupleConstructorArity !== undefined &&
    (site.arity === undefined || type.tupleConstructorArity === site.arity) &&
    rustWildcardCollisionNamespaces(type, callerParsed.filePath, workspace, site.inScope).includes(
      'value',
    )
  )
    return type;
  claimType(scopes, site);
  return null;
}

/**
 * The associated fn a type-qualified path names (`Meters::new`): rustc resolves
 * the head in the type namespace and the tail among the items of that type's
 * impls, so a homonym on another type, or the name reaching this file through a
 * glob rather than a named `use`, changes nothing. Refuses on a miss or a tie
 * (an inherent and a trait fn of one name), so an enum variant or a type outside
 * the workspace falls through unchanged.
 */
function associatedMember(
  owner: SymbolDefinition,
  lookup: QualifiedLookup,
  alias?: AliasResolution,
): SymbolDefinition | null | undefined {
  const { site, scopes, callerParsed } = lookup;
  const method = findAssociatedFn(owner, canonicalRustIdent(site.name), lookup, alias);
  // A same-name local method may belong to a different instantiation.
  if (method === null) return rejectQualifiedCall(lookup);
  if (!method) {
    claimType(scopes, site);
    return undefined;
  }
  const facts = qualifiedFacts.get(scopes.defs);
  const range = method.declarationRange;
  if (!facts || !range) return method;
  const restriction = facts.inherentVisibility.get(method.filePath)?.[
    range.startLine + ':' + range.startCol
  ];
  if (
    restriction &&
    !rustRestrictionAdmits(
      restriction,
      method.filePath,
      callerParsed.filePath,
      facts.workspace,
      site.inScope,
    )
  )
    return rejectQualifiedCall(lookup);
  return method;
}

function* rustDefinitionsNamed(
  name: string,
  scopes: ScopeResolutionIndexes,
): Generator<SymbolDefinition> {
  const seen = new Set<string>();
  for (const key of rustIdentVariants(name)) {
    for (const defId of scopes.qualifiedNames.get(key)) {
      if (seen.has(defId)) continue;
      seen.add(defId);
      const def = scopes.defs.get(defId);
      if (def) yield def;
    }
  }
}

/** A closure inherits its enclosing generics, a nested function item does
 * not (E0401). Only function items carry declaration arity. */
function parameterVisibleFrom(owner: ScopeId, lookup: QualifiedLookup): boolean {
  let id = lookup.site.inScope;
  while (id !== owner) {
    const scope = lookup.scopes.scopeTree.getScope(id);
    if (!scope?.parent || scope.kind === 'Class' || scope.kind === 'Namespace') return false;
    if (
      scope.kind === 'Function' &&
      scope.ownedDefs.some((def) => def.type === 'Function' && def.parameterCount !== undefined)
    )
      return false;
    id = scope.parent;
  }
  return true;
}

/** A type or const parameter owns its name even when it has no concrete
 * definition. Compare such names by their declaration, never by spelling. */
function parameterKey(
  claim: ReturnType<typeof lookupRustNameClaim>,
  lookup: QualifiedLookup,
  atCall: boolean,
): string | undefined {
  if (claim.status === 'resolved') {
    const constant = claim.bindings[0]?.def;
    if (
      constant?.type === 'Const' &&
      claim.bindings.every(({ def }) => def.nodeId === constant.nodeId)
    )
      return constant.nodeId;
    return;
  }
  // An alias or impl cannot capture its enclosing function's generics.
  if (!atCall) return;
  const scope = claim.scope;
  if (scope?.kind !== 'Function' && scope?.kind !== 'Class') return;
  if (claim.status !== 'blocked' || claim.claims.length !== 1) return;
  const parameter = claim.claims[0];
  if (parameter.kind !== 'binding' || !parameter.hoisted || !parameterVisibleFrom(scope.id, lookup))
    return;
  return 'parameter:' + scope.id + ':' + parameter.name;
}

const PRIMITIVE_TYPE = /^(?:[iu](?:8|16|32|64|128|size)|f32|f64|bool|char|str)$/;

function inherentArgumentKey(
  text: string,
  bound: string | undefined,
  lookup: QualifiedLookup,
  atCall = false,
): string | undefined {
  const arg = unbraceArgument(text);
  if (/^[-\d]/.test(arg))
    return rustConstInteger(arg, bound, () => {
      const facts = qualifiedFacts.get(lookup.scopes.defs);
      if (!facts) return false;
      const at =
        lookup.site.atRange ?? lookup.scopes.scopeTree.getScope(lookup.site.inScope)?.range;
      return permitsOverflow(
        facts.overflowRules,
        lookup.callerParsed.filePath,
        at,
        facts.workspace,
      );
    });
  if (arg === 'true' || arg === 'false') return bound === 'bool' ? arg : undefined;
  if (arg.startsWith("'")) return bound === 'char' ? rustCharValue(arg) : undefined;
  const isConst = bound && CONST_BOUND.test(bound);
  if (!/^(?:r#)?[_\p{XID_Start}]\p{XID_Continue}*$/u.test(arg)) return;
  const claim = lookupRustNameClaim(lookup.site.inScope, arg, lookup.scopes, {
    purpose: isConst ? 'value' : 'type',
  });
  if (!isConst && claim.status === 'absent' && PRIMITIVE_TYPE.test(arg)) return arg;
  return parameterKey(claim, lookup, atCall);
}

/** Bind each fixed argument in the scope that wrote it, including
 * defaults on a nominal declaration and the receiver of an impl. */
function argumentKeyAt(def: ArgumentSite, lookup: QualifiedLookup): QualifiedLookup | undefined {
  const { filePath, declarationRange: range } = def;
  const moduleScope = lookup.workspaceIndex.moduleScopeByFile.get(filePath);
  if (!range || !moduleScope) return;
  const item = def.type === 'Method' ? 'Function' : 'Class';
  const kind = def.type === 'TypeAlias' ? 'Block' : item;
  const inScope = makeScopeId({ filePath, range, kind });
  const atRange = kind === 'Function' ? lookup.scopes.scopeTree.getParent(inScope)?.range : range;
  return {
    ...lookup,
    callerParsed: { filePath, moduleScope: moduleScope.id },
    site: { inScope, atRange, name: lookup.site.name },
  };
}

function receiverArguments(
  path: string,
  owner: SymbolDefinition,
  alias: AliasResolution | undefined,
  infer: boolean,
): readonly ReceiverArgument[] {
  const written = receiverTypeArguments(path);
  const declaration = alias?.alias ?? owner;
  const parameters = new Map<string, ReceiverArgument>();
  let nextHole = 0;
  const hole = infer ? () => --nextHole : undefined;
  const args =
    !written && infer
      ? (declaration.typeParameters?.map((_, i) => ({ head: -1 - i })) ?? [])
      : applyDefaults(
          declaration,
          (written ?? []).map((text) => argumentPattern(text, parameters, undefined, hole)),
        );
  return alias?.args ? substitute(alias.args, args) : args;
}

const CONST_BOUND = /^(?:bool|char|[iu](?:8|16|32|64|128|size))$/;

function literalOrParameter(name: string, bound?: string): boolean {
  return /^[-'{\d]/.test(name) || (bound !== undefined && CONST_BOUND.test(bound));
}

const STANDARD_TYPE =
  /^(?:(?:(?:std|alloc)::(?:vec::Vec|boxed::Box|string::String)|(?:std|core)::(?:option::Option|result::Result))|Vec|Box|String|Option|Result)$/;

/** The file-wide binding table can include a sibling inline module's
 * declaration. A bare path reaches it only through an import. */
function visibleConstructor(
  selected: SymbolDefinition,
  site: QualifiedLookup,
  name: string,
): boolean {
  const { scopes, callerParsed } = site;
  if (name.includes('::') || selected.filePath !== callerParsed.filePath) return true;
  const declaration = argumentKeyAt(selected, site);
  const workspace = rustImportWorkspaceOf(scopes);
  if (!declaration || !workspace) return true;
  const module = (scope: ScopeId) => rustInlineScopePath(scope, workspace.parsedFiles);
  if (module(declaration.site.inScope) === module(site.site.inScope)) return true;
  return (
    lookupRustNameClaim(site.site.inScope, name, scopes, { purpose: 'type' }).imports.length > 0
  );
}

const BUILTIN_ARGUMENTS = new Set(['&', '&mut', '*const', '*mut', '()', '[]', '[;]']);

function argumentOwner(name: string, lookup: QualifiedLookup) {
  if (BUILTIN_ARGUMENTS.has(name) || name.startsWith('fn ')) return { head: name };
  const selected = name.includes('::') ? aliasPath(name, lookup) : lookupTypePath(name, lookup);
  if (selected && visibleConstructor(selected, lookup, name)) {
    const owner = concreteOwner(selected, lookup);
    const alias = qualifiedFacts.get(lookup.scopes.defs)?.aliasOwners.get(selected.nodeId);
    if (owner) return { head: owner.nodeId, owner, alias };
    if (selected.type === 'TypeAlias') return { head: selected.nodeId, owner: selected };
    return;
  }
  if (!STANDARD_TYPE.test(name)) return;
  const root = name.split('::', 1)[0];
  const claim = lookupRustNameClaim(lookup.site.inScope, root, lookup.scopes, { purpose: 'type' });
  if (!selected && claim.status !== 'absent') return;
  return { head: 'prelude:' + name.split('::').at(-1) };
}

/** Arrays, tuples, primitives and a forwarded parameter have no nominal
 * definition. Substitute them only within an argument, never as an owner. */
function nonNominalAlias(
  alias: SymbolDefinition,
  supplied: readonly ReceiverArgument[],
  lookup: QualifiedLookup,
): ReceiverArgument | undefined {
  if (!alias.declaredType || supplied.length !== (alias.typeParameters?.length ?? 0)) return;
  const site = argumentKeyAt(alias, lookup);
  if (!site || !isUniqueAlias(alias, site.site.inScope, lookup.scopes)) return;
  const parameters = new Map(alias.typeParameters?.map((param, i) => [param.name, { head: i }]));
  const body = argumentPattern(alias.declaredType, parameters, alias);
  // A standard type may have no indexed declaration. Keep its arguments
  // and let argumentOwner check for shadowing in the alias's own scope.
  if (
    body.at &&
    !PRIMITIVE_TYPE.test(alias.declaredType) &&
    (typeof body.head !== 'string' || !STANDARD_TYPE.test(body.head))
  )
    return;
  return substitute([body], supplied)[0];
}

/** Resolve leaves in their own scopes. The budget limits expansion of
 * cyclic aliases and repeated default arguments. */
function argumentResolver(lookup: QualifiedLookup, atCall: boolean) {
  let remaining = 1024;
  function resolve(arg: ReceiverArgument, bound?: string, depth = 0): ReceiverArgument | undefined {
    if (--remaining < 0 || depth > 32 || arg.head === '') return;
    if (typeof arg.head === 'number') return arg;
    const site = arg.at ? argumentKeyAt(arg.at, lookup) : lookup;
    if (!site) return;
    const target = literalOrParameter(arg.head, bound) ? undefined : argumentOwner(arg.head, site);
    if (!target) {
      if (arg.args) return;
      const head = inherentArgumentKey(arg.head, bound, site, atCall && !arg.at);
      return head === undefined ? undefined : { head };
    }
    return application(target, arg.args ?? [], depth);
  }
  function application(
    { head, owner, alias }: NonNullable<ReturnType<typeof argumentOwner>>,
    args: readonly ReceiverArgument[],
    depth: number,
  ): ReceiverArgument | undefined {
    const supplied = owner ? applyDefaults(alias?.alias ?? owner, args) : args;
    if (owner?.type === 'TypeAlias') {
      const body = nonNominalAlias(owner, supplied, lookup);
      return body && resolve(body, undefined, depth + 1);
    }
    const children = alias?.args ? substitute(alias.args, supplied) : supplied;
    if (!children.length) return { head };
    const keys: ReceiverArgument[] = [];
    for (const [i, child] of children.entries()) {
      const bound = head === '[;]' && i === 1 ? 'usize' : owner?.typeParameters?.[i]?.bound;
      const key = resolve(child, bound, depth + 1);
      if (key === undefined) return;
      keys.push(key);
    }
    return { head, args: keys };
  }
  return resolve;
}

/** Infer a bare receiver from a unique impl, but retain defaults and
 * explicit holes when matching a written application or alias. */
function matchesInherentReceiver(
  owner: SymbolDefinition,
  method: SymbolDefinition,
  lookup: QualifiedLookup,
  alias?: AliasResolution,
): boolean {
  if (!alias && !lookup.writtenOwner.endsWith('>')) return true;
  const range = method.declarationRange;
  if (!range) return true;
  const captured = qualifiedFacts.get(lookup.scopes.defs)?.specializations.get(method.filePath)?.[
    range.startLine + ':' + range.startCol
  ];
  if (!captured) return true;
  const omitted = captured.length < (owner.typeParameters?.length ?? 0);
  if (!omitted && captured.every((arg) => arg === null)) return true;
  const args = applyDefaults(
    owner,
    captured.map((arg, i) => {
      const value = arg ?? i;
      return typeof value === 'object' ? value : { head: value };
    }),
  );
  const declaration = argumentKeyAt(method, lookup);
  if (!declaration) return false;
  const written = receiverArguments(lookup.writtenOwner, owner, alias, true);
  const implKey = argumentResolver(declaration, false);
  const callKey = argumentResolver(lookup, true);
  const match = receiverMatcher();
  const uses = omitted ? parameterCounts(args) : undefined;
  return args.every((required, i) => {
    if (captured[i] === null && (!omitted || uses?.get(i) === 1)) return true;
    const bound = owner.typeParameters?.[i]?.bound;
    const expected = implKey(required, bound);
    if (expected === undefined || written[i] === undefined) return false;
    const supplied = callKey(written[i], bound);
    return supplied !== undefined && match(expected, supplied);
  });
}

function findAssociatedFn(
  owner: SymbolDefinition,
  name: string,
  lookup: QualifiedLookup,
  alias?: AliasResolution,
): SymbolDefinition | null | undefined {
  let unique: SymbolDefinition | null | undefined;
  for (const def of rustDefinitionsNamed(name, lookup.scopes)) {
    if (def.ownerId !== owner.nodeId || !isOverloadableCallable(def.type)) continue;
    if (!matchesInherentReceiver(owner, def, lookup, alias)) {
      unique ??= null;
      continue;
    }
    if (unique) return null;
    unique = def;
  }
  return unique;
}

function lexicalTypeOwner(
  name: string,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  if (name === 'Self') return enclosingSelfType(inScope, scopes);
  for (const key of rustIdentVariants(name)) {
    // The owner of `T::new()` is the type chosen for `T`, never the trait that bounds it.
    if (bindsTypeParameter(inScope, key, scopes)) return undefined;
    const owner = findClassBindingInScope(inScope, key, scopes, undefined, {
      purpose: 'type',
      uniqueQualifiedNameFallback: false,
    });
    if (owner !== undefined) return owner;
    const { bindings } = lookupNameClaim(inScope, key, scopes, { purpose: 'type' });
    const alias = bindings.find(({ def }) => def.type === 'TypeAlias');
    if (alias) return alias.def;
  }
  return undefined;
}

function enclosingSelfType(
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
): SymbolDefinition | undefined {
  // An item nested in a method cannot inherit the outer item's Self (E0401).
  for (let id: ScopeId | null = inScope; id !== null; ) {
    const scope = scopes.scopeTree.getScope(id);
    if (!scope) break;
    if (scope.kind === 'Function') {
      const owner = scope.ownedDefs.find((def) => def.type === 'Method')?.ownerId;
      return owner === undefined ? undefined : scopes.defs.get(owner);
    }
    id = scope.parent;
  }
  return undefined;
}

/**
 * The module the call site sits in: its file's module path plus any `mod` blocks
 * around it. Walking the scope chain (rather than reading the file alone) is what
 * makes `super::` correct from inside an inline module.
 */
function callerModuleOf(
  callerParsed: RustCaller,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  index: RustModuleIndex,
): RustModule | undefined {
  const fileModule = moduleOfFile(callerParsed.filePath, index);
  if (fileModule === undefined) return undefined;

  const inline: string[] = [];
  let scopeId: ScopeId | null = inScope;
  while (scopeId !== null) {
    const scope = scopes.scopeTree.getScope(scopeId);
    if (scope === undefined) break;
    if (scope.kind === 'Namespace') {
      const nsDef = scope.ownedDefs.find((d) => d.type === 'Namespace');
      const name = nsDef?.qualifiedName;
      if (name !== undefined && name.length > 0) {
        inline.unshift(canonicalRustIdent(name.slice(name.lastIndexOf('.') + 1)));
      }
    }
    scopeId = scope.parent;
  }
  return { crateRoot: fileModule.crateRoot, segments: [...fileModule.segments, ...inline] };
}

/**
 * Module paths the qualifier could name, in rustc's first-segment lookup order.
 * An anchored path (`crate::`, `self::`, `super::`) names exactly one module and
 * admits no alternatives.
 */
function* candidateModules(
  anchored: { readonly module: RustModule; readonly anchored: boolean },
  qualifier: readonly string[],
  callerModule: RustModule,
  { callerParsed, scopes, workspaceIndex, index, site }: QualifiedLookup,
): Generator<DeclaredCandidate> {
  if (anchored.anchored) {
    yield { ...anchored.module, declaredPath: qualifier };
    return;
  }

  // 1. A submodule the caller actually DECLARES (`mod inner { … }` or
  //    `mod tools;`) — the in-scope type-namespace binding.
  //
  //    This must be checked, not assumed. Yielding `callerModule ++ qualifier`
  //    unconditionally let file layout outrank a real `use` binding: with
  //    `use crate::b;` in `src/a/mod.rs` and an undeclared (or `cfg`-gated)
  //    `src/a/b.rs` sitting on disk, `b::f()` bound to the sibling file, where
  //    rustc resolves it to `crate::b` (#2741 review).
  //
  //    A `mod` declaration — inline or file-backed — emits a `Namespace` def
  //    bound in the declaring scope, so the check is a binding lookup.
  const head = qualifier[0];
  if (head === undefined) return;
  const claim = lookupRustNameClaim(site.inScope, head, scopes, { purpose: 'type' });
  if (claim.status !== 'absent' && claim.bindings.length === 0 && claim.imports.length === 0)
    return;
  if (claim.bindings.some(({ def }) => isShapeLike(def.type) || def.type === 'Typedef')) return;
  if (claim.imports.length > 0) {
    for (const importedModule of importedModulesNamed(head, scopes, workspaceIndex, index, site)) {
      yield importedCandidate(importedModule, qualifier);
    }
    return;
  }
  const claimed = namespaceClaimCandidate(
    claim,
    qualifier,
    callerParsed.filePath,
    scopes,
    workspaceIndex,
    index,
  );
  if (claimed !== undefined) {
    if (claimed !== null) yield claimed;
    return;
  }
  if (declaresSubmodule(callerParsed, callerModule, head, workspaceIndex, index, scopes, claim)) {
    yield {
      crateRoot: callerModule.crateRoot,
      segments: [...callerModule.segments, ...qualifier],
      declaredPath: ['self', ...qualifier],
    };
    return;
  }

  // 3. Crate-root-relative (`a::b::f()` written from a nested module — 2015
  //    edition style, and still what a single-file crate looks like).
  //
  //    Skipped when the head already names something else in the caller's own
  //    module. This is the loosest candidate — a guess at a path the caller never
  //    wrote — and in Rust 2018 a bare first segment resolves in the caller's
  //    module, not at the crate root, so a local binding for it settles the
  //    question. Without the check, a crate-root `mod` whose name matches an
  //    imported TYPE captured the call:
  //
  //      // src/lib.rs
  //      pub mod Buffer { pub fn with_capacity() -> usize { 111 } }
  //      // src/b.rs
  //      use crate::c::Buffer;                        // the real target, in c.rs
  //      pub fn call() -> usize { Buffer::with_capacity() }
  //
  //    which yielded `CALLS b::call -> lib.rs:Buffer.with_capacity`, an edge to a
  //    callee the source never names. The base emitted no edge at all, and per the
  //    doctrine quoted in `ids.ts` that is the correct failure direction: a missing
  //    edge is recoverable, a fabricated caller silently misleads `impact`.
  if (
    claim.status === 'absent' &&
    callerModule.segments.length > 0 &&
    !headBoundLocally(callerParsed, head, scopes)
  ) {
    yield {
      crateRoot: callerModule.crateRoot,
      segments: [...qualifier],
      declaredPath: ['crate', ...qualifier],
    };
  }
}

function importedCandidate(
  imported: DeclaredCandidate,
  qualifier: readonly string[],
): DeclaredCandidate {
  if (qualifier.length === 1) return imported;
  const tail = qualifier.slice(1);
  return {
    ...imported,
    declaredPath: imported.declaredFile ? ['self', ...tail] : undefined,
    segments: [...imported.segments, ...tail],
  };
}

/** A namespace binding selects one module. A tie prevents lower-priority candidates. */
function namespaceClaimCandidate(
  claim: ReturnType<typeof lookupNameClaim>,
  qualifier: readonly string[],
  callerFile: string,
  scopes: ScopeResolutionIndexes,
  workspaceIndex: WorkspaceResolutionIndex,
  index: RustModuleIndex,
): DeclaredCandidate | null | undefined {
  const namespaces = claim.bindings.filter(({ def }) => def.type === 'Namespace');
  if (namespaces.length === 0) return undefined;
  const modules = new Map<string, RustModule>();
  for (const { def } of namespaces) {
    const target = moduleOfImport(
      { targetFile: def.filePath, targetExportedName: qualifier[0]!, targetDefId: def.nodeId },
      scopes,
      workspaceIndex,
      index,
    );
    if (target !== undefined) modules.set(moduleKey(target), target);
  }
  if (modules.size === 0) return undefined;
  if (modules.size !== 1) return null;
  const selected = modules.values().next().value!;
  return {
    crateRoot: selected.crateRoot,
    segments: [...selected.segments, ...qualifier.slice(1)],
    declaredPath: namespaces.every(({ def }) => def.filePath === callerFile)
      ? ['self', ...qualifier]
      : undefined,
  };
}

/** Modules selected by the nearest lexical type-namespace import. */
function* importedModulesNamed(
  name: string | undefined,
  scopes: ScopeResolutionIndexes,
  workspaceIndex: WorkspaceResolutionIndex,
  index: RustModuleIndex,
  site: QualifiedSite,
): Generator<DeclaredCandidate> {
  if (name === undefined) return;
  const canonical = canonicalRustIdent(name);
  for (const key of rustIdentVariants(canonical)) {
    for (const edge of lookupNameClaim(site.inScope, key, scopes, { purpose: 'type' }).imports) {
      if (canonicalRustIdent(edge.localName) !== canonical) continue;
      // An unresolved use still owns the qualifier. In particular E0761
      // must not fall through to the only indexed function with this name.
      if (edge.targetFile === null && edge.targetDefId === undefined)
        rejectQualifiedCall({ site, scopes });
      const importedModule = moduleOfImport(edge, scopes, workspaceIndex, index);
      if (importedModule !== undefined) yield importedModule;
    }
  }
}

/**
 * The module a `use` binding names, or `undefined` when it names a symbol.
 *
 * Path-based import resolution lands on the module's own file
 * (`use crate::tools;` → `tools.rs`). Cargo-aware resolution instead binds the
 * module's DECLARATION — the `Namespace` def `mod tools;` leaves in its parent's
 * file — so the module is the parent's path plus the def's name. Only a
 * declaration bound at its file's top level (or carrying its enclosing path in
 * `namespacePrefix`) is read this way; a nested inline `mod` def records no
 * enclosing path, and guessing one could name the wrong module.
 */
function moduleOfImport(
  edge: {
    readonly targetFile: string | null;
    readonly targetExportedName: string;
    readonly targetDefId?: string;
  },
  scopes: ScopeResolutionIndexes,
  workspaceIndex: WorkspaceResolutionIndex,
  index: RustModuleIndex,
): DeclaredCandidate | undefined {
  const declaration =
    edge.targetDefId === undefined ? undefined : scopes.defs.get(edge.targetDefId);
  if (declaration !== undefined && declaration.type !== 'Namespace') return undefined;
  if (declaration?.type === 'Namespace' && declaration.qualifiedName !== undefined) {
    const rawName = tailSegment(declaration.qualifiedName);
    if (!isModuleLevelMember(declaration, rawName, workspaceIndex)) return undefined;
    const parent = moduleOfDef(declaration.filePath, declaration.namespacePrefix, index);
    if (parent === undefined) return undefined;
    const name = canonicalRustIdent(rawName);
    return { crateRoot: parent.crateRoot, segments: [...parent.segments, name] };
  }
  if (edge.targetFile === null) return undefined;
  const importedModule = moduleOfFile(edge.targetFile, index);
  if (importedModule === undefined) return undefined;
  if (!importNamesModule(edge.targetExportedName, importedModule)) {
    // A path attribute can give a file a different logical name. Require
    // evidence for that name in every occurrence of the imported file.
    const workspace = qualifiedFacts.get(scopes.defs)?.workspace;
    const locations =
      workspace && rustModuleLocations(edge.targetFile, '', ['self'], false, workspace);
    const name = canonicalRustIdent(edge.targetExportedName);
    if (!locations?.length || !locations.every((at) => at.segment === name)) return undefined;
  }
  return { ...importedModule, declaredFile: edge.targetFile };
}

/**
 * Is `name` bound in the caller's own module to anything that is NOT a module?
 *
 * A `use crate::c::Buffer;` binds the TYPE `Buffer`, so a bare `Buffer::…` path in
 * that file resolves through the import — never to a same-named module elsewhere in
 * the crate. Module bindings are excluded so the legitimate `use crate::tools;`
 * case, which candidate 2 already handles, is not double-counted here.
 */
function headBoundLocally(
  callerParsed: RustCaller,
  name: string | undefined,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (name === undefined) return false;
  // Read through `lookupBindingsAt`, not the raw `Scope.bindings` map: a `use`
  // binding is finalize OUTPUT and is absent from the scope's own local table, so
  // the direct read saw nothing for exactly the imported-type case this guards
  // (contract I8 in `contract/scope-resolver.ts` requires this channel anyway).
  for (const key of rustIdentVariants(name)) {
    for (const ref of lookupBindingsAt(callerParsed.moduleScope, key, scopes)) {
      if (ref.def.type !== 'Namespace') return true;
    }
  }
  return false;
}

/** Tail segment of a dot-joined qualified name (`outer.tools` → `tools`). */
function tailSegment(qualifiedName: string): string {
  return qualifiedName.slice(qualifiedName.lastIndexOf('.') + 1);
}

/**
 * Does the caller's own module declare `name` as a submodule (`mod name;` or
 * `mod name { … }`)?
 *
 * Answered against the set of module paths the workspace actually DECLARES, so it
 * holds at any nesting depth. The previous binding lookup went through
 * `moduleScopeByFile`, which maps a file to its root `Module` scope only: a `mod`
 * nested inside an inline `mod` binds in that parent module's scope and was
 * therefore invisible. `mod outer { mod tools { … } fn dispatch() { tools::dispatch() } }`
 * skipped this candidate entirely and fell through to the lexical tier, which
 * reinstated the very #2730 self-loop this hook exists to prevent.
 *
 * Still a declaration check, not a filesystem probe: the set is built from
 * `Namespace` defs, so an undeclared (or `cfg`-gated) file sitting on disk
 * contributes nothing and cannot outrank a real `use` binding (#2741 review).
 */
function declaresSubmodule(
  callerParsed: RustCaller,
  callerModule: RustModule,
  name: string,
  workspaceIndex: WorkspaceResolutionIndex,
  index: RustModuleIndex,
  scopes: ScopeResolutionIndexes,
  claim: ReturnType<typeof lookupNameClaim>,
): boolean {
  // A file-backed child of an inline module is bound in that namespace,
  // outside the file root. Use the lexical claim we already looked up.
  if (
    claim.scope?.kind === 'Namespace' &&
    claim.bindings.some((ref) => ref.origin === 'local' && ref.def.type === 'Namespace')
  )
    return true;

  // Inline modules at any depth, keyed by full path.
  const inline = passIndexFor(workspaceIndex, index, scopes).inlineModuleKeys;
  if (
    inline.has(
      moduleKey({ crateRoot: callerModule.crateRoot, segments: [...callerModule.segments, name] }),
    )
  ) {
    return true;
  }

  // File-backed submodules (`mod tools;`) still go through the declaring scope's
  // binding table. A `Namespace` def bound locally is the DECLARATION; probing the
  // file set instead would let an undeclared or `cfg`-gated file on disk outrank a
  // real `use` binding (#2741 review).
  const moduleScope = workspaceIndex.moduleScopeByFile.get(callerParsed.filePath);
  if (moduleScope === undefined) return false;
  for (const key of rustIdentVariants(name)) {
    for (const ref of moduleScope.bindings.get(key) ?? []) {
      if (ref.origin === 'local' && ref.def.type === 'Namespace') return true;
    }
  }
  return false;
}

/**
 * Does this `use` binding name the module it resolved to, rather than a symbol
 * declared inside it?
 *
 * The edge's `targetExportedName` is the tail of the written path, so comparing
 * it to the resolved module's own tail separates the two cases exactly:
 *
 *   use crate::tools;                 tail `tools`         module ['tools']     ✓
 *   use crate::a::b as tools;         tail `b`             module ['a','b']     ✓ (alias)
 *   use crate::tools::{self, Ctx};    tail `tools`         module ['tools']     ✓
 *   use crate::client::ClientBuilder; tail `ClientBuilder` module ['client']    ✗ a type
 *
 * An import of the crate-root module itself has no tail segment to match; those
 * are left to the anchored (`crate::`) channel rather than guessed at here.
 */
function importNamesModule(targetExportedName: string, module: RustModule): boolean {
  const tail = module.segments[module.segments.length - 1];
  return tail !== undefined && tail === canonicalRustIdent(targetExportedName);
}

/**
 * Is `def` a MEMBER of its module, rather than merely a callable sitting in the
 * same file?
 *
 * Module membership cannot be inferred from the file path: a `fn` nested inside
 * another `fn` has the same `filePath`, the same bare `qualifiedName` and no
 * owner, so a path-only test counts it as a second member of the module. That
 * ties `findMemberInModule`, which then refuses and hands the site back to the
 * lexical walk — reinstating the very self-loop #2730 fixes, from a module that
 * merely happens to contain a local helper (#2741 review H3).
 *
 * The scope model already draws the line exactly: a module-level item is bound
 * with `origin: 'local'` in its module's own scope, a function-local item binds
 * in the enclosing Block, and an `impl`/trait method binds in the Class scope.
 * So membership is a binding lookup, not a path comparison.
 *
 * Inline-`mod` members bind in their `Namespace` scope rather than the file's
 * Module scope, and reaching that scope would mean walking every child scope
 * (faulting them in from disk on the out-of-core path). They are instead
 * identified by the `namespacePrefix` the shared tagging pass stamps on them,
 * which a file-module member never carries. Residual: a `fn` nested inside a
 * `fn` that is itself inside an inline `mod` inherits that prefix and is still
 * counted — a strictly smaller hole than before, and one that only costs a
 * refusal, never a wrong edge.
 */
function isModuleLevelMember(
  def: SymbolDefinition,
  name: string,
  workspaceIndex: WorkspaceResolutionIndex,
): boolean {
  if (def.namespacePrefix !== undefined && def.namespacePrefix !== '') return true;
  const moduleScope = workspaceIndex.moduleScopeByFile.get(def.filePath);
  if (moduleScope === undefined) return false;
  for (const key of rustIdentVariants(name)) {
    for (const ref of moduleScope.bindings.get(key) ?? []) {
      if (ref.origin === 'local' && ref.def.nodeId === def.nodeId) return true;
    }
  }
  return false;
}

/** A callable named `name` declared directly in `targetModule`. Refuses on a tie. */
function findMemberInModule(
  targetModule: DeclaredCandidate,
  name: string,
  scopes: ScopeResolutionIndexes,
  workspaceIndex: WorkspaceResolutionIndex,
  index: RustModuleIndex,
  accepts: (type: SymbolDefinition['type']) => boolean = isOverloadableCallable,
): SymbolDefinition | undefined {
  let unique: SymbolDefinition | undefined;
  for (const def of rustDefinitionsNamed(name, scopes)) {
    if (!accepts(def.type)) continue;
    if (targetModule.declaredFile !== undefined && def.filePath !== targetModule.declaredFile)
      continue;
    const defModule = moduleOfDef(def.filePath, def.namespacePrefix, index);
    if (defModule === undefined || !sameModule(defModule, targetModule)) continue;
    if (!isModuleLevelMember(def, name, workspaceIndex)) continue;
    if (unique) return undefined;
    unique = def;
  }
  return unique;
}

/**
 * A member the target module re-exports rather than declares (`pub use
 * crate::tools::dispatch;`). rustc treats a re-export as an ordinary binding in
 * the module's resolution table, so a call through the facade must land on the
 * original definition.
 *
 * Finalize does NOT create a local binding for a re-export on the re-exporting
 * module's own scope — a `pub use` is modelled as visibility granted to
 * IMPORTERS, so the re-exporting file's `bindings` map is empty. The re-export
 * survives as an `ImportEdge` on that module scope, which is what this reads.
 *
 * Known limitation: only FILE modules are reachable here. `moduleScopeByFile`
 * holds one Module scope per file, so a re-export declared inside an inline
 * `mod facade { pub use … }` has no entry and is not resolved. Reaching it would
 * mean walking every child scope, which faults the whole scope tree back in from
 * disk on the out-of-core path — the cost this index exists to avoid. A miss
 * here falls through to the unchanged chain rather than guessing (#2741 review).
 */
function findReexportedMember(
  targetModule: DeclaredCandidate,
  name: string,
  scopes: ScopeResolutionIndexes,
  workspaceIndex: WorkspaceResolutionIndex,
  index: RustModuleIndex,
): SymbolDefinition | undefined {
  let unique: SymbolDefinition | undefined;
  let count = 0;

  const canonical = canonicalRustIdent(name);
  for (const moduleScope of moduleScopesFor(targetModule, workspaceIndex, index, scopes)) {
    if (
      targetModule.declaredFile !== undefined &&
      moduleScope.filePath !== targetModule.declaredFile
    )
      continue;
    for (const edge of scopes.imports.edgesAt(moduleScope.id) ?? []) {
      if (canonicalRustIdent(edge.localName) !== canonical) continue;
      // Only a `pub use` re-exports. A private `use` (`named`) makes the name
      // visible INSIDE the module and does not put it on the module's public
      // surface, so treating one as a re-export resolved paths that do not
      // compile. `alias` carries `pub use x::y as name`, which does re-export.
      if (edge.kind !== 'reexport' && edge.kind !== 'alias') continue;

      const resolved = resolveReexportTarget(edge, canonical, scopes, workspaceIndex);
      if (resolved === undefined) continue;
      // Refuse on a tie rather than taking whichever file the pool happened to
      // parse first: two `cfg`-exclusive facades re-exporting the same name are
      // indistinguishable here, and picking one is a coin flip baked into the graph.
      if (unique !== undefined && resolved.nodeId !== unique.nodeId) return undefined;
      unique = resolved;
      count++;
    }
  }
  return count >= 1 ? unique : undefined;
}

/**
 * Module → the file-module scopes that realise it, built once per resolution
 * pass instead of per candidate.
 *
 * The previous shape walked all of `workspaceIndex.moduleScopeByFile` for every
 * candidate module of every qualified call, so total cost grew as
 * `sites x files`. On the out-of-core scope index that walk is worse than CPU:
 * `moduleScopeByFile` fetches through `scopeTree.getScope`, so a full sweep can
 * fault every module scope back in from disk — the exact pattern
 * `workspace-index.ts` added `exportedCallableByName` to avoid (#2741 review).
 *
 * Keyed on the `WorkspaceResolutionIndex` identity, which is rebuilt per pass.
 */
interface PassModuleIndex {
  /** Module identity key → the file-module scopes realising it. */
  readonly scopesByModule: ReadonlyMap<string, readonly Scope[]>;
  /**
   * Every module name resolution may legitimately see: the file-derived names
   * from the path index, UNIONED with inline `mod x { … }` names, which exist in
   * no file path and would otherwise be rejected by the negative filter before
   * any candidate ran (#2742).
   */
  readonly knownModuleNames: ReadonlySet<string>;
  /**
   * `moduleKey` of every INLINE module path in the workspace, at any depth.
   * Distinct from `knownModuleNames`, a flat name set used only as a negative
   * filter: this one answers "is `<callerModule>::<name>` a real inline
   * submodule", which the name set cannot (two unrelated modules share a tail).
   */
  readonly inlineModuleKeys: ReadonlySet<string>;
}

/**
 * DELIBERATELY NOT ON `utils/per-file-set.ts` (#2909 sweep), unlike
 * {@link moduleIndexFor} above. {@link passIndexFor} takes THREE inputs —
 * `workspaceIndex`, `index` and `scopes` — and keys on the first alone; the
 * builder reads `scopes.defs.byId` and `index`, neither of which is derivable
 * from the key, and `perFileSet`'s `build: (key) => T` hands the builder
 * nothing but the key. Sound here only because all three share the resolution
 * pass's lifetime, which is an invariant the primitive cannot express.
 */
const MODULE_SCOPE_CACHE = new WeakMap<WorkspaceResolutionIndex, PassModuleIndex>();

function moduleKey(module: RustModule): string {
  return `${module.crateRoot}\u0000${module.segments.join('::')}`;
}

function passIndexFor(
  workspaceIndex: WorkspaceResolutionIndex,
  index: RustModuleIndex,
  scopes: ScopeResolutionIndexes,
): PassModuleIndex {
  let pass = MODULE_SCOPE_CACHE.get(workspaceIndex);
  if (pass === undefined) {
    const scopesByModule = new Map<string, Scope[]>();
    const knownModuleNames = new Set<string>(index.moduleNames);

    // Inline `mod x { … }` never appears in a file path, so its name exists only
    // as a `Namespace` def. Read from the def index rather than from module-scope
    // bindings: `moduleScopeByFile` holds each file's ROOT `Module` scope only, so
    // a binding walk saw depth-1 inline modules and missed every nested one —
    // `mod outer { mod tools { … } }` left `tools` out of the set, and this gate
    // then rejected `tools::dispatch()` before any module walk could resolve it.
    //
    // One pass over the defs, memoized per resolution pass on the WeakMap above,
    // over an already-resident in-memory index — the same order of work as the
    // binding walk it replaces, and it subsumes it (a `mod` declaration at any
    // depth is a `Namespace` def).
    //
    // The same pass records every INLINE module path, which is what
    // `declaresSubmodule` needs at depth > 1.
    //
    // Derived from the MEMBERS, not from the `Namespace` defs: a `mod` def carries
    // no nesting information of its own (`mod outer { mod tools { … } }` gives the
    // inner def `qualifiedName: 'tools'` and NO `namespacePrefix`), whereas every
    // def inside it is stamped `outer.tools` by `tagNamespacePrefixes`. A
    // `Namespace` scope also owns its OWN def rather than its children's, so
    // walking scopes cannot answer this either — the `mod outer` scope lists
    // `outer`, never `tools`.
    //
    // Restricted to non-empty prefixes on purpose: those come from `mod` blocks in
    // source, so this stays a DECLARATION check. Including file-derived modules
    // here would let an undeclared (or `cfg`-gated) file on disk outrank a real
    // `use` binding — the #2741 review regression. File-backed submodules keep
    // going through the binding check in `declaresSubmodule`.
    //
    // A module containing no defs at all is absent, which is harmless: it has no
    // member for a qualified call to resolve to.
    const inlineModuleKeys = new Set<string>();
    for (const def of scopes.defs.byId.values()) {
      if (def.type === 'Namespace' && def.qualifiedName !== undefined) {
        knownModuleNames.add(canonicalRustIdent(tailSegment(def.qualifiedName)));
      }
      if (def.namespacePrefix === undefined || def.namespacePrefix === '') continue;
      const declaringModule = moduleOfDef(def.filePath, def.namespacePrefix, index);
      if (declaringModule !== undefined) inlineModuleKeys.add(moduleKey(declaringModule));
    }

    for (const [filePath, moduleScope] of workspaceIndex.moduleScopeByFile) {
      const fileModule = moduleOfFile(filePath, index);
      if (fileModule === undefined) continue;
      const key = moduleKey(fileModule);
      const bucket = scopesByModule.get(key);
      if (bucket === undefined) scopesByModule.set(key, [moduleScope]);
      else bucket.push(moduleScope);
    }
    pass = { scopesByModule, knownModuleNames, inlineModuleKeys };
    MODULE_SCOPE_CACHE.set(workspaceIndex, pass);
  }
  return pass;
}

function moduleScopesFor(
  targetModule: RustModule,
  workspaceIndex: WorkspaceResolutionIndex,
  index: RustModuleIndex,
  scopes: ScopeResolutionIndexes,
): readonly Scope[] {
  return (
    passIndexFor(workspaceIndex, index, scopes).scopesByModule.get(moduleKey(targetModule)) ??
    EMPTY_SCOPES
  );
}

const EMPTY_SCOPES: readonly Scope[] = Object.freeze([]);

/** Follow one re-export edge to the definition it exposes. */
function resolveReexportTarget(
  edge: { readonly targetDefId?: string; readonly targetFile: string | null },
  name: string,
  scopes: ScopeResolutionIndexes,
  workspaceIndex: WorkspaceResolutionIndex,
): SymbolDefinition | undefined {
  const viaDefId = edge.targetDefId;
  if (viaDefId !== undefined) {
    const def = scopes.defs.get(viaDefId);
    if (def !== undefined && isOverloadableCallable(def.type)) return def;
  }
  // No pre-resolved def id: fall back to the exporting file's own module.
  if (edge.targetFile === null) return undefined;
  return findExportedCallable(edge.targetFile, name, workspaceIndex);
}

/** Module-scope callable declared locally by `targetFile`. */
function findExportedCallable(
  targetFile: string,
  name: string,
  workspaceIndex: WorkspaceResolutionIndex,
): SymbolDefinition | undefined {
  const moduleScope = workspaceIndex.moduleScopeByFile.get(targetFile);
  if (moduleScope === undefined) return undefined;
  for (const key of rustIdentVariants(name)) {
    for (const ref of moduleScope.bindings.get(key) ?? []) {
      if (ref.origin === 'local' && isOverloadableCallable(ref.def.type)) return ref.def;
    }
  }
  return undefined;
}
