import { soleBindingDefinition } from 'gitnexus-shared/scope-resolution/name-claims.js';
import type { ParsedFile, ReferenceSite, ScopeId, SymbolDefinition } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { indexTopLevelExportsByName, makeScopeId } from 'gitnexus-shared';
import { sourceRangeKey } from '../../utils/ast-helpers.js';
import { canonicalModuleExportName, canonicalTypeScriptName } from './identifiers.js';
import { declarationScope } from './module-kind.js';
import { exportedTypeCompanion, rememberExportedType } from './merge-bindings.js';
import type { ReceiverFacts } from './awaited.js';
import type { ConditionalEsmExports } from '../../ts-js-export-marker.js';
import {
  projectTsconfigFor,
  sameModuleKind,
  tsconfigFor,
  type TsconfigIndex,
  type TsconfigScope,
} from './tsconfig.js';
import { nodePackageIsEsm, type NodeWorkspacePackages } from './workspace-packages.js';

/** The export name ECMAScript gives a module's default export. */
const DEFAULT_EXPORT_NAME = 'default';

type NativeModule = { format: 'esm' | 'commonjs'; definitions: readonly SymbolDefinition[] };
const formatExports = new WeakMap<ParsedFile, NativeModule>();

// Live imports still name a declaration, but a later write prevents us
// from selecting its initializer at an arbitrary invocation in another file.
const changedExports = new WeakSet<SymbolDefinition>();

/** The written signature can differ from the declaration that owns the body. */
export interface PublishedCallable {
  readonly definition: SymbolDefinition;
  readonly annotation?: NonNullable<ReceiverFacts['annotatedCallables']>[string];
  readonly reason: 'import-resolved' | 'returned-callable';
}

/** A publication can forward a function or return a distinct closure. */
export interface WrappedCalls {
  readonly exports: Map<SymbolDefinition, PublishedCallable | null>;
  readonly direct: Map<ReferenceSite, PublishedCallable>;
  readonly copies: Map<ReferenceSite, PublishedCallable>;
}
export const wrappedCallTargets = new WeakMap<ScopeResolutionIndexes, WrappedCalls>();

export function isChangedModuleValue(def: SymbolDefinition): boolean {
  return changedExports.has(def);
}

function markChangedExports(
  exports: Map<string, SymbolDefinition>,
  writes: readonly string[] | 'dynamic',
) {
  const names = writes === 'dynamic' ? undefined : new Set(writes);
  for (const [name, def] of exports) {
    if ((def.type !== 'Function' && def.type !== 'Class') || def.independentExport === name)
      continue;
    if (names && !names.has(canonicalTypeScriptName(def.qualifiedName))) continue;
    // A snapshot and a live export can share the identical declaration ID.
    const live = { ...def };
    const companion = exportedTypeCompanion(def);
    if (companion) rememberExportedType(live, companion);
    changedExports.add(live);
    exports.set(name, live);
  }
}

/** A guarded reference to module.exports can also occur in a native ES module. */
export function hasCommonJsWrapper(file: ParsedFile): boolean {
  const bound = formatExports.get(file);
  if (bound) return bound.format === 'commonjs';
  return (
    file.captureSideChannel === true || declarationScope(file.captureSideChannel)?.commonJs === true
  );
}

function explicitEsmDefinitions(
  file: ParsedFile,
  esm?: ConditionalEsmExports,
): readonly SymbolDefinition[] {
  if (!esm) return file.localDefs;
  const definitions: SymbolDefinition[] = [];
  for (const def of file.localDefs) {
    const publication = def.nameRange && esm.declarations[sourceRangeKey(def.nameRange)];
    if (publication) definitions.push({ ...def, isExported: true, ...publication });
  }
  return definitions;
}

function commonJsDefinitions(
  definitions: readonly SymbolDefinition[],
  positions?: readonly string[],
): readonly SymbolDefinition[] {
  if (!positions?.length) return definitions;
  const candidates = definitions.filter((def) => {
    const at = def.declarationRange;
    return def.type === 'Function' && at && positions.includes(`${at.startLine}:${at.startCol}`);
  });
  if (candidates.length !== 1) return definitions;
  return definitions.map((def) =>
    def === candidates[0] ? { ...def, isExported: true, isDefaultExport: true } : def,
  );
}

function projectModuleFormat(
  filePath: string,
  configs: TsconfigIndex | null,
  packages: NodeWorkspacePackages | null,
  hasModuleSyntax?: boolean,
): NativeModule['format'] | undefined {
  const isJs = /\.jsx?$/i.test(filePath);
  const mode = isJs ? undefined : projectTsconfigFor(configs, filePath, sameModuleKind)?.module;
  const nodeMode = /^node(?:16|18|20|next)$/.test(mode ?? '');
  const esmEmit = /^(?:es6|es2015|es2020|es2022|esnext)$/.test(mode ?? '');
  const usesPackageFormat = !mode || nodeMode || esmEmit || mode === 'preserve';
  if (usesPackageFormat && nodePackageIsEsm(filePath, packages)) return 'esm';
  if ((isJs || esmEmit) && hasModuleSyntax) return 'esm';
  if (mode === 'commonjs' || nodeMode) return 'commonjs';
}

/** Apply the project's module detection rules after checking the file's syntax. */
export function isProjectModule(
  file: string,
  jsx: boolean,
  config: TsconfigScope | null,
  packages?: NodeWorkspacePackages | null,
): boolean {
  const nodeModule = /^node(?:16|18|20|next)$/.test(config?.module ?? '');
  const detection = config?.moduleDetection ?? (nodeModule ? 'force' : 'auto');
  if (detection === 'force') return true;
  if (detection === 'legacy') return false;
  if (/\.[cm][jt]s$/i.test(file)) return true;
  if (jsx && (config?.jsx === 'react-jsx' || config?.jsx === 'react-jsxdev')) return true;
  const nodeResolution = config?.moduleResolution
    ? ['node16', 'nodenext'].includes(config.moduleResolution)
    : nodeModule;
  return nodeResolution && nodePackageIsEsm(file, packages);
}

/** Project settings shared by TypeScript, JavaScript and Vue resolution. */
export type ModuleConfig = {
  tsconfigs?: TsconfigIndex | null;
  nodeWorkspacePackages?: NodeWorkspacePackages | null;
};

/**
 * Script declarations can shadow a runtime global across files. The capture
 * rules out module syntax and CommonJS indicators first. Declaration files
 * without module syntax stay global even with forced module detection.
 * For JavaScript, an explicit Node ES module package also keeps bindings local.
 * Vue components compile to modules regardless of their script contents.
 */
export function topLevelDeclarationsAreProgramGlobal(
  file: ParsedFile,
  config?: ModuleConfig,
  project = tsconfigFor(config?.tsconfigs ?? null, file.filePath),
): boolean {
  const scope = declarationScope(file.captureSideChannel);
  const filePath = file.filePath;
  if (scope?.scriptUnlessConfigured !== true || !/\.[cm]?[jt]sx?$/i.test(filePath)) return false;
  if (/\.d\.[cm]?ts$/i.test(filePath)) return true;
  const packages = config?.nodeWorkspacePackages ?? null;
  if (/\.jsx?$/i.test(filePath) && nodePackageIsEsm(filePath, packages)) return false;
  return !isProjectModule(filePath, scope.containsJsx === true, project, packages);
}

/** Resolve ambiguous .js/.ts syntax using the project's compiler and Node package scope. */
export function bindModuleFormatExports(
  files: readonly ParsedFile[],
  configs: TsconfigIndex | null,
  packages: NodeWorkspacePackages | null,
): void {
  for (const file of files) {
    const scope = declarationScope(file.captureSideChannel);
    const esm = scope?.conditionalEsmExports;
    const positions = scope?.possibleCommonJsDefaults;
    const possibleWrapper = file.captureSideChannel === true || scope?.commonJs;
    if ((!esm && !positions?.length && !possibleWrapper) || !/\.[jt]sx?$/i.test(file.filePath))
      continue;
    formatExports.delete(file);
    const format = projectModuleFormat(file.filePath, configs, packages, esm?.hasModuleSyntax);
    if (format === 'esm') {
      // A CommonJS wrapper alone supplies no exports in a native ES module.
      const definitions = !esm && possibleWrapper ? [] : explicitEsmDefinitions(file, esm);
      formatExports.set(file, { format: 'esm', definitions });
      continue;
    }
    if (format === 'commonjs')
      formatExports.set(file, {
        format,
        definitions: commonJsDefinitions(file.localDefs, positions),
      });
  }
}

/** `export * from M` never re-exports `M`'s default export (ECMA-262 `GetExportedNames`). */
export const ECMASCRIPT_WILDCARD_REEXPORT_EXCLUDED_NAMES: ReadonlySet<string> = new Set([
  DEFAULT_EXPORT_NAME,
]);

type NamespaceExport = readonly [name: string, definition: SymbolDefinition];

/** Import assignments can directly publish a member before module linking.
 * Only follow explicit exports from local namespace bodies. Other files and
 * ambiguous declarations cannot provide lexical evidence in this phase. */
function publishNamespaceAliases(parsed: ParsedFile) {
  const aliases = declarationScope(parsed.captureSideChannel)?.namespaceAliases;
  if (!aliases?.some((alias) => alias.exported)) return;
  const scopes = new Map(parsed.scopes.map((scope) => [scope.id, scope]));
  function publishedTarget(scope: ScopeId, target: string) {
    const [root, ...members] = target.split('.');
    let def = soleBindingDefinition(scopes.get(scope)?.bindings.get(root) ?? []);
    if (def?.type !== 'Namespace') return;
    for (const member of members) {
      if (def.type !== 'Namespace' || !def.declarationRange) return;
      const id = makeScopeId({
        filePath: parsed.filePath,
        kind: 'Namespace',
        range: def.declarationRange,
      });
      def = soleBindingDefinition(scopes.get(id)?.bindings.get(member) ?? []);
      if (!def?.namedExports?.includes(member)) return;
    }
    return def;
  }

  const values: NamespaceExport[] = [];
  const types: NamespaceExport[] = [];
  for (const { scope, name, target, exported } of aliases) {
    if (!exported) continue;
    const def = publishedTarget(scope, target);
    if (!def) continue;
    const published = isErasedDeclaration(def) ? types : values;
    published.push([name, def]);
  }
  return { values, types };
}

/** Keep written graph identities while exposing canonical ECMAScript export names. */
export function typescriptModuleExports(parsed: ParsedFile): ReadonlyMap<string, SymbolDefinition> {
  const definitions = formatExports.get(parsed)?.definitions ?? parsed.localDefs;
  const scope = declarationScope(parsed.captureSideChannel);
  if (scope?.script) {
    if (!scope.commonJs) return new Map();
    return publishedNames(
      definitions.filter((def) => def.isExported === true || def.namedExports?.length),
    );
  }
  const aliases = publishNamespaceAliases(parsed);
  const erased = definitions.filter(isErasedDeclaration);
  // A type and a value can share a spelling. Select the runtime declaration
  // first, preserving the erased type when it is the only owner.
  const values = erased.length
    ? definitions.filter((def) => !isErasedDeclaration(def))
    : definitions;
  const exports = publishedNames(values, aliases?.values, !!scope?.defaultWrappers);
  if (erased.length || aliases?.types.length) {
    for (const [name, def] of publishedNames(erased, aliases?.types)) {
      const value = exports.get(name);
      if (!value) exports.set(name, { ...def, typeOnlyExports: [name] });
      else if (name !== DEFAULT_EXPORT_NAME) rememberExportedType(value, def);
    }
  }
  const writes = scope?.returnedCallables?.moduleWrites;
  if (writes && !scope.commonJs) markChangedExports(exports, writes);
  // TS2595 forbids a named import of a class published via "export = ClassName".
  const assigned = scope?.assignedExport;
  if (assigned && exports.get(assigned)?.type === 'Class') exports.delete(assigned);
  return exports;
}

function isErasedDeclaration(def: SymbolDefinition): boolean {
  return def.type === 'Interface' || def.type === 'TypeAlias';
}

function publishedNames(
  definitions: readonly SymbolDefinition[],
  aliases?: readonly NamespaceExport[],
  wrapped = false,
): Map<string, SymbolDefinition> {
  const exports = new Map<string, SymbolDefinition>();
  const ambiguous = new Set<string>();
  const publish = (name: string, definition: SymbolDefinition) => {
    const previous = exports.get(name);
    if (previous && previous.nodeId !== definition.nodeId) ambiguous.add(name);
    else exports.set(name, definition);
  };
  for (const [spelling, definition] of indexTopLevelExportsByName(definitions)) {
    if (definition.namedExports === undefined) {
      publish(canonicalTypeScriptName(spelling), definition);
    } else {
      for (const written of definition.namedExports) {
        const name = canonicalModuleExportName(written);
        if (name !== null) publish(name, definition);
      }
    }
    for (const name of definition.typeOnlyExports ?? []) publish(name, definition);
  }
  // Publish each alias directly. The simple-name index would collapse
  // repeated aliases of A.run along with a distinct B.run.
  aliases?.forEach(([name, def]) =>
    publish(name, { ...def, namedExports: [name], isExported: true }),
  );
  for (const name of ambiguous) exports.delete(name);
  const defaultExport = findDefaultExport(definitions, wrapped);
  if (defaultExport) exports.set(DEFAULT_EXPORT_NAME, defaultExport);
  return exports;
}

function findDefaultExport(
  definitions: readonly SymbolDefinition[],
  wrapped: boolean,
): SymbolDefinition | undefined {
  // Indexing only the marked defs picks the same callable winner a named import
  // gets for overloads and `const f = () => …`; two differently named defaults
  // (invalid input) publish none. Most files have no default: skip the index.
  const marked = definitions.filter((definition) => definition.isDefaultExport === true);
  if (marked.length === 0) return undefined;
  const defaults = indexTopLevelExportsByName(marked);
  const only = defaults.size === 1 ? defaults.values().next().value : undefined;
  // A wrapper's result must not redirect its argument's named exports.
  return only && wrapped ? { ...only } : only;
}
