import {
  type CaptureMatch,
  type ParsedFile,
  type ReferenceSite,
  type Resolution,
  type ScopeId,
  type SymbolDefinition,
} from 'gitnexus-shared';
import { createReferenceLookup } from '../../resolve-references.js';
import { referenceSitesInScope } from '../../scope-extractor.js';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import type {
  ImportResolutionWorkspace,
  ScopeResolver,
} from '../../scope-resolution/contract/scope-resolver.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import {
  findAllCallableBindingsInScope,
  lookupNameClaim,
} from '../../scope-resolution/scope/walkers.js';
import { rustProvider } from '../rust.js';
import {
  synthesizeRustMacroArgumentCalls,
  type RustBlockMacro,
  type RustExternCrate,
  type RustSourceRange,
} from './captures.js';
import {
  statementWritesItems,
  standardMacro,
  standardMacroAt,
  type MacroEvaluation,
  type StandardCrate,
  isStandardCrate,
} from './macro-evaluation.js';
import {
  importMayBindMacroName,
  rustGlobIsOpaque,
  rustLayoutChildFile,
  rustLayoutCrateRootOf,
  rustMacroFactsOf,
  type RustGlobExports,
  type RustGlobNamespace,
} from './import-target.js';
import { resolveRustQualifiedFreeCall, rustImportWorkspaceOf } from './qualified-call.js';
import { canonicalRustIdent } from './visibility.js';

type ParsedImport = ParsedFile['parsedImports'][number];

type MacroProducer = { name: string; range: ReferenceSite['atRange'] };
const macroProducers = new WeakMap<ReferenceSite, MacroProducer>();

export const rustMacroReceiverCall: ScopeResolver['receiverCallSite'] = (site) =>
  macroProducers.get(site);

function recordMacroProducers(
  matches: readonly CaptureMatch[],
  sites: readonly ReferenceSite[],
): void {
  let byRange: Map<string, MacroProducer> | undefined;
  for (const match of matches) {
    const producer = match['@rust.receiver-producer'];
    const member = match['@reference.call.member'];
    if (!producer || !member) continue;
    byRange ??= new Map();
    byRange.set(sourceRangeKey(member.range), { name: producer.text, range: producer.range });
  }
  if (!byRange) return;
  const calls = new Map(sites.map((site) => [sourceRangeKey(site.atRange), site.name]));
  for (const site of sites) {
    const source = byRange.get(sourceRangeKey(site.atRange));
    if (source) {
      const name = calls.get(sourceRangeKey(source.range)) ?? source.name;
      macroProducers.set(site, { name, range: source.range });
    }
  }
}

const key = (position: { startLine: number; startCol: number }) =>
  position.startLine + ':' + position.startCol;

interface NamedImports {
  readonly sources: ParsedFile['parsedImports'];
  /** Globs in scopes nearer than the imports of the name. They compete with those
   * imports (E0659) when they export the name, and the macro bindings do not say. */
  readonly nearerGlobs: ParsedFile['parsedImports'];
}

interface VisibleImports {
  readonly imports: ParsedFile['parsedImports'];
  /** The imports that bind `name` at the invocation: a block-scoped `use`
   * shadows an outer one, so the innermost scope that imports the name wins. */
  readonly named: (name: string, namespace?: RustGlobNamespace) => NamedImports;
}

function visibleImports(
  file: ParsedFile,
  indexes: ScopeResolutionIndexes,
  start: ScopeId,
  exportable: ExportableNames,
): VisibleImports {
  const chain: ScopeId[] = [];
  for (const id of [start, ...indexes.scopeTree.getAncestors(start)]) {
    chain.push(id);
    // A child module has its own item imports. Textual macro_rules! scope is
    // handled separately by the registry.
    if (indexes.scopeTree.getScope(id)?.kind === 'Namespace') break;
  }
  const scopeOf = (imp: ParsedImport) => imp.declaredAtScope ?? file.moduleScope;
  const imports = file.parsedImports.filter((imp) => chain.includes(scopeOf(imp)));
  return {
    imports,
    named(name, namespace = 'macro') {
      const named = imports.filter(
        (imp) =>
          'localName' in imp &&
          canonicalRustIdent(imp.localName) === name &&
          exportable.mayBind(imp, file.filePath, namespace),
      );
      const nearerGlobs: ParsedImport[] = [];
      for (const scope of chain) {
        const sources = named.filter((imp) => scopeOf(imp) === scope);
        if (sources.length) return { sources, nearerGlobs };
        for (const imp of imports)
          if (imp.kind === 'wildcard' && scopeOf(imp) === scope) nearerGlobs.push(imp);
      }
      return { sources: [], nearerGlobs: [] };
    },
  };
}

interface MacroLookup {
  readonly lookup: ReturnType<typeof createReferenceLookup>;
  readonly definitions: ReadonlyMap<string, MacroEvaluation>;
  readonly imports: ParsedFile['parsedImports'];
  readonly importsNamed: VisibleImports['named'];
  readonly indexes: ScopeResolutionIndexes;
  readonly implicitPrelude: 'available' | 'disabled' | 'unknown';
  /** `::std`, `::core` and `::alloc` name the standard crates: no `extern crate other as std`
   * renames them in the crate. */
  readonly stdCrate: (crate: StandardCrate) => boolean;
  /** Whether a bare `std`, `core` or `alloc` at the site names that crate. */
  readonly standardRoot: (crate: StandardCrate) => boolean;
  readonly exportable: ExportableNames;
}

/** What a glob can export: what the modules it reaches declare or import, and anything at all when
 * the glob, or a module it republishes by glob (`pub use m::*`, as far as the module that wrote
 * each glob can see), has a glob that did not resolve. */
interface ExportableNames {
  /** Type-only imports cannot shadow macros, even when a nearer block imports the same name. */
  readonly mayBind: (source: ParsedImport, file: string, namespace: RustGlobNamespace) => boolean;
  /** An unresolved glob can export any name. Check the requested namespace for known modules. */
  readonly exports: (glob: ParsedImport, name: string, namespace?: RustGlobNamespace) => boolean;
  /** The glob names a standard crate (`use std::*`, `use core::prelude::v1::*`) and the module that
   * writes it declares or imports no name of that crate, so it exports standard items only. */
  readonly standard: (glob: ParsedImport) => boolean;
}

function canonicalMacroPath(path: string): string {
  return path.includes('r#') ? path.split('::').map(canonicalRustIdent).join('::') : path;
}

const STD_PATH = /^(::)?(std|core|alloc)::(?:(\w+)::)?(\w+)$/u;

/** Whether a standard path is bound here. `::std` is the crate the extern prelude names, whatever
 * the macro prelude holds (`#[macro_use]`, `#![no_implicit_prelude]`); a bare `std` is the nearest
 * name, so it also waits for the scope to leave it alone (`standardRoot`) and for the prelude. */
const standardIsBound = (absolute: boolean, crate: StandardCrate, context: MacroLookup): boolean =>
  absolute ? context.stdCrate(crate) : context.standardRoot(crate);

/** The standard macro a path names: the crate must export a macro of that name (`core::println!`
 * is none), in the module the path gives. */
function standardFromPath(path: string, context: MacroLookup): MacroEvaluation | undefined {
  const match = STD_PATH.exec(path);
  if (!match) return undefined;
  const crate = match[2] as StandardCrate;
  if (standardIsBound(match[1] !== undefined, crate, context))
    return standardMacroAt(match[4], crate, match[3]);
}

function importedStandard(name: string, context: MacroLookup): MacroEvaluation | undefined {
  const { sources, nearerGlobs } = context.importsNamed(name);
  if (sources.length) {
    return sources.length === 1 && !nearerGlobs.length
      ? standardFromPath(canonicalMacroPath(sources[0].targetRaw), context)
      : undefined;
  }
  if (context.implicitPrelude === 'available' && !globsMayExport(name, context.imports, context))
    return standardMacro(name);
}

const STD_GLOB = /^(?:::)?(std|core|alloc)(?:::|$)/u;

/**
 * Whether a glob among `imports` may export an item called `name`, which would shadow the
 * standard macro (or the `std` crate) of that name or make it ambiguous (rustc E0659). A glob
 * of a module under `std` exports only standard items. Any other glob is harmless when it
 * resolved to indexed source and none of the modules it reaches (itself or through the globs it
 * republishes) declares or imports the name. A glob that did not resolve (an external crate) may
 * export anything, and so may a glob of a module that republishes one by glob: that is a property
 * of this glob (`ExportableNames.exports`), so a name or an unresolved glob elsewhere in the
 * workspace does not make the others uncertain.
 */
function globsMayExport(
  name: string,
  imports: ParsedFile['parsedImports'],
  context: Pick<MacroLookup, 'exportable'>,
  namespace: RustGlobNamespace = 'macro',
): boolean {
  const { exports, standard } = context.exportable;
  return imports.some(
    (imp) => imp.kind === 'wildcard' && !standard(imp) && exports(imp, name, namespace),
  );
}

const STD_CRATE_PATH = /^::(?:std|core|alloc)::/u;
const STD_RELATIVE_PATH = /^(?:std|core|alloc)::/u;

/** A path whose first segment is an import of a standard crate (`use ::std as s;` then `s::m!`)
 * names the crate through that import, which binds the crate whatever the prelude holds. */
function aliasedStandardPath(path: string, context: MacroLookup): string | undefined {
  const [first, ...rest] = path.split('::');
  if (!first || rest.length === 0 || isStandardCrate(first)) return undefined;
  const { sources } = context.importsNamed(first, 'type');
  const [imp] = sources;
  if (sources.length !== 1 || !('importedName' in imp)) return undefined;
  const crate = canonicalRustIdent(imp.importedName);
  return isStandardCrate(crate) && importsCrate(imp, crate)
    ? '::' + crate + '::' + rest.join('::')
    : undefined;
}

/** A path that names the standard crate. `::std`, `::core` and `::alloc` always do. `std::m!` does so
 * unless a module called `std` shadows it in scope: then it is a module path like any other, bound
 * under its written spelling (macro-scope.ts). Any other absolute path names a crate of the
 * program (`::shared::m!`), bound under its written spelling in the same way. */
function isStandardPath(path: string, context: MacroLookup): boolean {
  const match = STD_PATH.exec(path);
  return (
    STD_CRATE_PATH.test(path) ||
    (match !== null &&
      STD_RELATIVE_PATH.test(path) &&
      context.standardRoot(match[2] as StandardCrate))
  );
}

/** The macro is named here only by an import of another module. The registry walks the scope chain
 * across modules, but what a module imports is not a name of its child modules (rustc: the
 * invocation falls back to the macro prelude). */
function onlyThroughHiddenImport(
  name: string,
  def: SymbolDefinition,
  file: ParsedFile,
  context: MacroLookup,
): boolean {
  const { sources } = context.importsNamed(name);
  if (sources.length > 0) return false;
  const hidden = file.parsedImports.filter(
    (imp) =>
      'localName' in imp &&
      canonicalRustIdent(imp.localName) === name &&
      context.exportable.mayBind(imp, file.filePath, 'macro'),
  );
  return (
    hidden.length > 0 &&
    hidden.every((imp) =>
      importBindsMacro(imp, name, def, context, imp.declaredAtScope ?? file.moduleScope),
    )
  );
}

/** Registry name fallbacks do not establish macro visibility. In a textual scope
 * the last preceding definition wins, including two definitions on one line. */
function resolveEvaluation(
  path: string,
  site: ReferenceSite,
  file: ParsedFile,
  context: MacroLookup,
): MacroEvaluation | undefined {
  const canonical = canonicalMacroPath(path);
  const standardPath = aliasedStandardPath(canonical, context) ?? canonical;
  if (isStandardPath(standardPath, context)) return standardFromPath(standardPath, context);
  // Any other path (`self::take`, `super::take`, `a::take`) is looked up under its written
  // spelling: `bindWrittenPathMacros` (macro-scope.ts) bound each module-qualified invocation
  // under that spelling, in the scope of the invocation, to the macro the path names. A path
  // rustc rejects, or one that names nothing indexed, has no such binding and finds no candidate.
  const name = path.includes('::') ? path : canonical;
  const candidates = context
    .lookup({ ...site, kind: 'macro', name })
    .filter((candidate) =>
      candidate.evidence.some(({ kind }) => kind === 'local' || kind === 'import'),
    )
    .filter((candidate) => !onlyThroughHiddenImport(name, candidate.def, file, context));
  if (!candidates.length) return importedStandard(name, context);
  const def = selectedMacro(candidates, file, name, site);
  if (!def?.declarationRange) {
    // Only candidates visible at this invocation can hide its standard prelude.
    return onlyPrecedingDeclarations(candidates, site, file)
      ? importedStandard(name, context)
      : undefined;
  }
  if (!importsPermitMacro(name, def, context)) return;
  const evaluation = context.definitions.get(def.filePath + ':' + key(def.declarationRange));
  if (!evaluation || 'rules' in evaluation) return evaluation;
  const bound = standardIsBound(evaluation.absolute === true, evaluation.crate ?? 'std', context);
  return bound ? evaluation : undefined;
}

function onlyPrecedingDeclarations(
  candidates: readonly Resolution[],
  site: ReferenceSite,
  file: ParsedFile,
): boolean {
  return candidates.every(
    ({ def, evidence }) =>
      def.filePath === file.filePath &&
      def.declarationRange &&
      precedes(site.atRange, def.declarationRange) &&
      evidence.some((event) => event.kind === 'local'),
  );
}

function importsPermitMacro(name: string, def: SymbolDefinition, context: MacroLookup): boolean {
  const { sources, nearerGlobs } = context.importsNamed(name);
  if (sources.length && nearerGlobs.length) return false;
  if (!sources.length) {
    // A macro glob and the macro prelude can make an unqualified name ambiguous (E0659).
    return name.includes('::') || wildcardsKeepNameUnambiguous(name, context);
  }
  return sources.every((imp) => importBindsMacro(imp, name, def, context));
}

function wildcardsKeepNameUnambiguous(name: string, context: MacroLookup): boolean {
  for (const imp of context.imports) {
    if (imp.kind !== 'wildcard') continue;
    const at = imp.atRange;
    if (standardMacro(name)) {
      if (
        context.implicitPrelude !== 'disabled' ||
        context.exportable.standard(imp) ||
        context.exportable.exports(imp, name)
      )
        return false;
      continue;
    }
    if (!at || !imp.declaredAtScope) return false;
    if (!hasResolvedEdgeAt(imp.declaredAtScope, at, context)) return false;
  }
  return true;
}

/** The file an import statement resolved to, or undefined when it did not resolve. */
function resolvedTargetAt(
  scope: ScopeId | undefined,
  at: ParsedImport['atRange'],
  context: Pick<MacroLookup, 'indexes'>,
): string | undefined {
  if (!scope || !at) return undefined;
  const edges = context.indexes.imports.edgesAt(scope) ?? [];
  return (
    edges.find(
      (edge) =>
        edge.atRange &&
        key(edge.atRange) === key(at) &&
        edge.targetFile !== null &&
        edge.linkStatus !== 'unresolved',
    )?.targetFile ?? undefined
  );
}

const hasResolvedEdgeAt = (
  scope: ScopeId | undefined,
  at: ParsedImport['atRange'],
  context: Pick<MacroLookup, 'indexes'>,
): boolean => resolvedTargetAt(scope, at, context) !== undefined;

function importBindsMacro(
  imp: ParsedImport,
  name: string,
  def: SymbolDefinition,
  context: MacroLookup,
  scope = imp.declaredAtScope,
): boolean {
  if (!scope) return false;
  const bindings = context.indexes.bindings.get(scope)?.get(name);
  return (
    bindings?.some(
      (binding) =>
        binding.def.nodeId === def.nodeId &&
        binding.via?.atRange &&
        binding.via.linkStatus !== 'unresolved' &&
        imp.atRange &&
        key(binding.via.atRange) === key(imp.atRange),
    ) ?? false
  );
}

function selectedMacro(
  candidates: readonly Resolution[],
  file: ParsedFile,
  name: string,
  site: ReferenceSite,
) {
  const local = candidates.every(
    ({ def, evidence }) =>
      def.filePath === file.filePath &&
      def.qualifiedName?.split('.').at(-1) === name &&
      evidence.some(({ kind }) => kind === 'local'),
  );
  if (!local) return candidates.length === 1 ? candidates[0].def : undefined;
  let latest: SymbolDefinition | undefined;
  for (const { def } of candidates) {
    const at = def.declarationRange;
    if (
      at &&
      precedes(at, site.atRange) &&
      (!latest?.declarationRange || precedes(latest.declarationRange, at))
    )
      latest = def;
  }
  return latest;
}

const precedes = (a: ReferenceSite['atRange'], b: ReferenceSite['atRange']) =>
  a.startLine < b.startLine || (a.startLine === b.startLine && a.startCol < b.startCol);

interface ResolutionEnv {
  readonly indexes: ScopeResolutionIndexes;
  readonly workspace: Parameters<typeof resolveRustQualifiedFreeCall>[3];
  readonly paths: Parameters<typeof resolveRustQualifiedFreeCall>[4];
  readonly lookup: MacroLookup['lookup'];
  readonly definitions: ReadonlyMap<string, MacroEvaluation>;
  readonly exportable: ExportableNames;
}

/** A glob that did not resolve exports anything. One that did exports what its module declares
 * and what the globs it republishes export, so `opaque` follows those (and reads a cycle once). */
function exportableNamesOf(
  files: readonly ParsedFile[],
  indexes: ScopeResolutionIndexes,
  context: ImportResolutionWorkspace,
): ExportableNames {
  const hosts = new Map<ParsedImport, ParsedFile>();
  for (const file of files)
    for (const imp of file.parsedImports) if (imp.kind === 'wildcard') hosts.set(imp, file);
  const standard = (glob: ParsedImport): boolean => {
    const crate = STD_GLOB.exec(canonicalMacroPath(glob.targetRaw))?.[1];
    const file = hosts.get(glob);
    if (crate === undefined || !file) return false;
    const scope = glob.declaredAtScope ?? file.moduleScope;
    const own = (imp: ParsedImport) => (imp.declaredAtScope ?? file.moduleScope) === scope;
    return (
      !indexes.scopeTree.getScope(scope)?.bindings.has(crate) &&
      !file.parsedImports.some(
        (imp) => own(imp) && ('localName' in imp ? imp.localName === crate : false),
      )
    );
  };
  const classify = (glob: ParsedImport): RustGlobExports => {
    if (standard(glob)) return 'closed';
    const target = resolvedTargetAt(glob.declaredAtScope, glob.atRange, { indexes });
    return target === undefined ? 'opaque' : { target };
  };
  const known = new Map<ParsedImport, Map<string, boolean>>();
  const exports = (
    glob: ParsedImport,
    name: string,
    namespace: RustGlobNamespace = 'macro',
  ): boolean => {
    const byName = known.get(glob) ?? new Map<string, boolean>();
    known.set(glob, byName);
    const key = namespace + ':' + name;
    let result = byName.get(key);
    if (result === undefined) {
      const host = hosts.get(glob)?.filePath ?? '';
      result = rustGlobIsOpaque(glob, host, context, classify, name, namespace);
      byName.set(key, result);
    }
    return result;
  };
  return {
    exports,
    standard,
    mayBind: (source, file, namespace) => importMayBindMacroName(source, file, context, namespace),
  };
}

function indexMacros(files: readonly ParsedFile[]) {
  const definitions = new Map<string, MacroEvaluation>();
  for (const file of files) {
    for (const [at, behavior] of Object.entries(rustMacroFactsOf(file).definitions ?? {}))
      definitions.set(file.filePath + ':' + at, behavior);
  }
  return definitions;
}

/** The nearest module scope: the items of an enclosing module are not names in a child module. */
function moduleScopeOf(scope: ScopeId, indexes: ScopeResolutionIndexes): ScopeId {
  for (const id of [scope, ...indexes.scopeTree.getAncestors(scope)]) {
    const kind = indexes.scopeTree.getScope(id)?.kind;
    if (kind === 'Namespace' || kind === 'Module') return id;
  }
  return scope;
}

/** A macro never occupies the type namespace. A module-level fallback can
 * also surface a sibling's nested module without a binding in this scope. */
function claimShadowsCrate(
  claim: ReturnType<typeof lookupNameClaim>,
  crate: StandardCrate,
): boolean {
  if (claim.status === 'blocked') {
    // The namespace-aware import lookup already checked named imports.
    return !claim.imports.length || claim.claims.some((entry) => entry.kind !== 'import');
  }
  return claim.bindings.some(({ def, origin }) => {
    if (def.type === 'Macro') return false;
    if (def.type !== 'Namespace' || origin !== 'local') return true;
    return claim.scope?.bindings.get(crate)?.some((b) => b.def.nodeId === def.nodeId);
  });
}

/** What a site's `std` (or `core`, `alloc`) is: `shadowed` by a `mod std`, an import or a glob export
 * of the site's own module (a name of a parent module is no name here), `explicit` where the module
 * imports the standard crate (`use ::std;`) or has `extern crate std;` at its top, or `free`, the
 * name the extern prelude gives. */
type RootBinding = 'shadowed' | 'explicit' | 'free';

function rootBinding(
  site: ReferenceSite,
  visible: VisibleImports,
  context: Pick<MacroLookup, 'indexes' | 'exportable'>,
  file: ParsedFile,
  crate: StandardCrate,
): RootBinding {
  const { indexes } = context;
  const claim = lookupNameClaim(site.inScope, crate, indexes, {
    position: site.atRange,
    purpose: 'type',
  });
  const { sources, nearerGlobs } = visible.named(crate, 'type');
  const named = sources[0];
  const shadow = claimShadowsCrate(claim, crate);
  if (named) {
    const importScope = named.declaredAtScope ?? file.moduleScope;
    const nearerItem =
      shadow && claim.scope && indexes.scopeTree.getAncestors(claim.scope.id).includes(importScope);
    if (nearerItem || globsMayExport(crate, nearerGlobs, context, 'type')) return 'shadowed';
    return sources.every((imp) => importsCrate(imp, crate)) ? 'explicit' : 'shadowed';
  }
  const own = moduleScopeOf(site.inScope, indexes);
  if (shadow && claim.scope !== undefined && moduleScopeOf(claim.scope.id, indexes) === own)
    return 'shadowed';
  const items = (rustMacroFactsOf(file).externCrates ?? []).filter(
    (item) => (item.alias ?? item.name) === crate && externItemReaches(item, site, own, file),
  );
  if (items.length > 0) return items.every((item) => item.name === crate) ? 'explicit' : 'shadowed';
  return globsMayExport(crate, visible.imports, context, 'type') ? 'shadowed' : 'free';
}

/** An `extern crate` item binds its name in the module it stands in: the top level of the file, or
 * the module or block that holds it. */
function externItemReaches(
  item: RustExternCrate,
  site: ReferenceSite,
  siteModule: ScopeId,
  file: ParsedFile,
): boolean {
  return item.scope ? withinRange(site.atRange, item.scope) : siteModule === file.moduleScope;
}

function withinRange(at: { startLine: number; startCol: number }, range: RustSourceRange): boolean {
  const [startLine, startCol, endLine, endCol] = range;
  const after = at.startLine - startLine || at.startCol - startCol;
  const before = at.startLine - endLine || at.startCol - endCol;
  return after >= 0 && before < 0;
}

/** The import names the crate `crate` itself (`use ::std;`, `use std;`), not an item of it. */
const importsCrate = (imp: ParsedImport, crate: StandardCrate): boolean =>
  'importedName' in imp &&
  canonicalRustIdent(imp.importedName) === crate &&
  canonicalMacroPath(imp.targetRaw).replace(/^::/u, '') === crate;

/** The module files that carry no extern prelude: a declaration `#[no_implicit_prelude] mod name;`
 * names them, or the module that declares them has none (a module inherits the attribute from the
 * module it is declared in: the parent file's own top-level attribute, a module of the parent file
 * that has it and holds the declaration, or the parent file's own declaration in turn). */
function noPreludeModuleFiles(
  files: readonly ParsedFile[],
  paths: ReadonlySet<string>,
): (file: ParsedFile) => boolean {
  const context = { parsedFiles: files };
  const declarations = new Map<string, { parent: string; attributed: boolean }>();
  for (const parent of files) {
    const facts = rustMacroFactsOf(parent);
    for (const mod of facts.mods) {
      const child = rustLayoutChildFile(parent.filePath, mod.name, context, paths);
      if (child === null) continue;
      const at = { startLine: mod.line, startCol: mod.column ?? 0 };
      const attributed =
        mod.noImplicitPrelude === true ||
        facts.noImplicitPrelude === true ||
        (facts.noImplicitPreludeScopes ?? []).some((range) => withinRange(at, range));
      declarations.set(child, { parent: parent.filePath, attributed });
    }
  }
  return (file) => {
    const seen = new Set<string>();
    for (let at = file.filePath; ; ) {
      const next = declarations.get(at);
      if (!next || seen.has(at)) return false;
      if (next.attributed) return true;
      seen.add(at);
      at = next.parent;
    }
  };
}

/** What a crate declares about its standard crates at its root: the names an `extern crate other as
 * std;` rebinds in the extern prelude, and the attributes that remove the crates from it. */
interface CrateStandard {
  readonly rebound: ReadonlySet<string>;
  readonly noImplicitPrelude: boolean;
  readonly noStd: boolean;
  /** The file is a module that `#[no_implicit_prelude] mod name;` (or an enclosing one) declares. */
  readonly inheritsNoPrelude: boolean;
}

function crateStandard(root: ParsedFile | undefined, inheritsNoPrelude: boolean): CrateStandard {
  const facts = root ? rustMacroFactsOf(root) : undefined;
  return {
    inheritsNoPrelude,
    rebound: new Set(
      (facts?.externCrates ?? [])
        .filter((item) => !item.scope && item.alias !== undefined && item.alias !== item.name)
        .map((item) => item.alias ?? ''),
    ),
    noImplicitPrelude: facts?.noImplicitPrelude === true,
    noStd: facts?.noStd === true,
  };
}

const STD_QUALIFIED_CALL = /^(?:::)?std\s*::/u;

/** Promote the calls evaluated by one file's macro invocations. The result is
 * undefined when the file's reference sites stay as they are. */
function macroPreludeAvailability(
  disabled: boolean,
  implicitPrelude: boolean,
): MacroLookup['implicitPrelude'] {
  if (disabled) return 'disabled';
  return implicitPrelude ? 'available' : 'unknown';
}

// Rust's r#name and name denote the same identifier. The scope index retains
// declaration spellings, so look up both before accepting the outer function.
function visibleCallSpelling(
  site: ReferenceSite,
  alternative: string,
  indexes: ScopeResolutionIndexes,
): string | undefined {
  const options = { position: site.atRange, purpose: 'value', callee: true } as const;
  const other = lookupNameClaim(site.inScope, alternative, indexes, options);
  if (!other.scope) return site.name;
  const written = lookupNameClaim(site.inScope, site.name, indexes, options);
  if (!written.scope) return alternative;
  if (other.scope.id !== written.scope.id) {
    return indexes.scopeTree.getAncestors(other.scope.id).includes(written.scope.id)
      ? alternative
      : site.name;
  }
  // Two lets can shadow one another in one block. A let only takes effect
  // after its initializer and wins over an item hoisted to that block.
  const a = other.claims.at(-1)?.availableFrom;
  const b = written.claims.at(-1)?.availableFrom;
  if (!a) return b ? site.name : undefined;
  if (!b) return alternative;
  return a.startLine > b.startLine || (a.startLine === b.startLine && a.startCol > b.startCol)
    ? alternative
    : site.name;
}

function rustCallSpellings(file: ParsedFile, indexes: ScopeResolutionIndexes) {
  const raw = new Set<string>();
  for (const scope of file.scopes) {
    for (const claim of scope.nameClaims ?? []) {
      if (claim.name.startsWith('r#')) raw.add(canonicalRustIdent(claim.name));
    }
  }
  const spell = (site: ReferenceSite): ReferenceSite | undefined => {
    if (site.kind !== 'call' || site.callForm !== 'free' || site.rawQualifiedName) return site;
    const escaped = site.name.startsWith('r#');
    if (!escaped && !raw.has(site.name)) return site;
    const alternative = escaped ? canonicalRustIdent(site.name) : 'r#' + site.name;
    const name = visibleCallSpelling(site, alternative, indexes);
    if (!name) return undefined;
    return name === site.name ? site : { ...site, name };
  };
  return (sites: readonly ReferenceSite[]) => {
    if (!raw.size && !sites.some((site) => site.name.startsWith('r#'))) return sites;
    return sites.map(spell).filter((site) => site !== undefined);
  };
}

function resolveFileMacroArguments(
  file: ParsedFile,
  { implicitPrelude, standard }: { implicitPrelude: boolean; standard: CrateStandard },
  env: ResolutionEnv,
): readonly ReferenceSite[] | undefined {
  const { indexes } = env;
  const importsByScope = new Map<ScopeId, VisibleImports>();
  const importsAt = (scope: ScopeId) => {
    let visible = importsByScope.get(scope);
    if (!visible) {
      visible = visibleImports(file, indexes, scope, env.exportable);
      importsByScope.set(scope, visible);
    }
    return visible;
  };
  const facts = rustMacroFactsOf(file);
  const stdCrate = (crate: StandardCrate) => !standard.rebound.has(crate);
  // The extern prelude gives a bare `std` unless an attribute removes it; an import or an
  // `extern crate` of the standard crate binds it whatever the prelude holds.
  const preludeDisabled = (site: ReferenceSite) =>
    standard.noImplicitPrelude ||
    standard.inheritsNoPrelude ||
    !!facts.noImplicitPrelude ||
    (facts.noImplicitPreludeScopes ?? []).some((range) => withinRange(site.atRange, range));
  const externPrelude = (site: ReferenceSite, crate: StandardCrate) =>
    stdCrate(crate) && !preludeDisabled(site) && !(crate === 'std' && standard.noStd);
  const rootIs = (site: ReferenceSite, crate: StandardCrate) => {
    const binding = rootBinding(site, importsAt(site.inScope), env, file, crate);
    if (binding === 'explicit') return stdCrate(crate);
    return binding === 'free' && externPrelude(site, crate);
  };
  const rootIsStd = (site: ReferenceSite) => rootIs(site, 'std');
  const qualified = (site: ReferenceSite) =>
    resolveRustQualifiedFreeCall(site, file, indexes, env.workspace, env.paths);

  const spellings = rustCallSpellings(file, indexes);
  const references = spellings(file.referenceSites);
  const ordinary = references.filter(
    (site) =>
      !(
        site.kind === 'call' &&
        STD_QUALIFIED_CALL.test(site.rawQualifiedName ?? '') &&
        rootIsStd(site) &&
        !qualified(site)
      ),
  );
  const { invocations: inputs, blockMacros } = rustMacroFactsOf(file);
  const additions: ReferenceSite[] = [];
  // Blocks that an item macro known to write items fills: the calls written in them name the
  // module's items or the block's own, and the index cannot tell which.
  const filled: RustBlockMacro['block'][] = [];
  for (const site of ordinary) {
    if (site.kind !== 'macro') continue;
    const location = key(site.atRange);
    const input = inputs?.[location];
    const statement = blockMacros?.[location];
    if (!input && !statement) continue;
    const visible = importsAt(site.inScope);
    const context: MacroLookup = {
      lookup: env.lookup,
      definitions: env.definitions,
      indexes,
      imports: visible.imports,
      importsNamed: visible.named,
      implicitPrelude: macroPreludeAvailability(preludeDisabled(site), implicitPrelude),
      stdCrate,
      standardRoot: (crate) => rootIs(site, crate),
      exportable: env.exportable,
    };
    const resolve = (path: string) => resolveEvaluation(path, site, file, context);
    if (statement && statementWritesItems(statement.path, resolve)) filled.push(statement.block);
    if (!input) continue;
    const matches = synthesizeRustMacroArgumentCalls(input, resolve);
    const sites = spellings(
      referenceSitesInScope(matches, file.filePath, site.inScope, rustProvider, indexes.scopeTree),
    );
    recordMacroProducers(matches, sites);
    additions.push(...sites);
  }
  const proven = additions.filter(
    (site) => !withinAny(filled, site.atRange) && isProvenAddition(site, qualified, indexes),
  );
  if (proven.length || references !== file.referenceSites || ordinary.length !== references.length)
    return ordinary.concat(proven);
}

function withinAny(blocks: readonly RustBlockMacro['block'][], at: ReferenceSite['atRange']) {
  const after = (line: number, col: number) => at.startLine - line || at.startCol - col;
  return blocks.some(
    ([startLine, startCol, endLine, endCol]) =>
      after(startLine, startCol) >= 0 && after(endLine, endCol) < 0,
  );
}

function isProvenAddition(
  site: ReferenceSite,
  qualified: (site: ReferenceSite) => unknown,
  indexes: ScopeResolutionIndexes,
): boolean {
  if (site.rawQualifiedName) return qualified(site) !== undefined;
  if (site.callForm !== 'free') return true;
  return (
    findAllCallableBindingsInScope(site.inScope, site.name, indexes, {
      position: site.atRange,
      purpose: 'value',
      callee: true,
    }).length === 1
  );
}

/** Promote evaluated expressions only after textual and imported macro bindings are available. */
export const resolveRustMacroArguments: NonNullable<ScopeResolver['resolveDependentReferences']> = (
  files,
  indexes,
  workspace,
  paths,
) => {
  const replacements = new Map<string, readonly ReferenceSite[]>();
  const definitions = indexMacros(files);
  const lookup = createReferenceLookup({ scopes: indexes, ownedMembersByOwner: () => [] });
  const crateOf = (file: ParsedFile) =>
    rustLayoutCrateRootOf(file.filePath, { parsedFiles: files }, paths);
  const opaqueCrates = new Set(
    files.filter((file) => rustMacroFactsOf(file).uncertainPrelude).map(crateOf),
  );
  const filesByPath = new Map(files.map((file) => [file.filePath, file]));
  const declaredWithoutPrelude = noPreludeModuleFiles(files, paths);
  const unexpandedCrates = new Set(
    files.filter((file) => rustMacroFactsOf(file).unexpandedItems).map(crateOf),
  );
  const exportable = exportableNamesOf(
    files,
    indexes,
    rustImportWorkspaceOf(indexes) ?? {
      parsedFiles: files,
      allFilePaths: paths,
      resolutionConfig: undefined,
    },
  );
  const env: ResolutionEnv = {
    indexes,
    workspace,
    paths,
    lookup,
    definitions,
    exportable,
  };

  for (const file of files) {
    if (
      unexpandedCrates.size &&
      (unexpandedCrates.has(null) || unexpandedCrates.has(crateOf(file)))
    )
      continue;
    const outside = (crates: ReadonlySet<string | null>) =>
      !crates.size || (!crates.has(null) && !crates.has(crateOf(file)));
    const sites = resolveFileMacroArguments(
      file,
      {
        implicitPrelude: outside(opaqueCrates),
        standard: crateStandard(
          filesByPath.get(crateOf(file) ?? file.filePath),
          declaredWithoutPrelude(file),
        ),
      },
      env,
    );
    if (sites) replacements.set(file.filePath, sites);
  }
  return replacements;
};
