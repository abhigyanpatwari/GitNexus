/**
 * Which type declarations an `extension` in a given file can name (#4461).
 *
 * A Swift type name resolves in the extension's own module first, and
 * otherwise among the modules its file imports. An import also brings in
 * whatever that module re-exports with `@_exported import`. A declaration in
 * a module the file does not import is not a candidate. This is the rule the
 * global-name fallback veto uses (`name-fallback-visibility.ts`), with module
 * identity from `swiftModuleKeysOf` and import names from `parsedImports`,
 * closed over re-exports.
 *
 * The workspace-owner pass runs before import edges are resolved, so the
 * predicate reads only module membership and the written imports. Every
 * question it cannot answer counts the candidate as visible: a module of
 * unknown identity, a one-file or non-importable module, an import of a
 * submodule or of one declaration (`import class Coll.Array` counts as
 * `import Coll`), and a re-export in any file of a visible module. The
 * visible set can only grow that way, so an owner it finds unique is unique,
 * and the true owner is not left out. SwiftPM target dependencies are not
 * modelled beyond the imports: importing a module that is not a dependency
 * does not compile.
 */

import type { ParsedFile, Scope, SymbolDefinition } from 'gitnexus-shared';
import type { SwiftCaptureSideChannel } from './name-facts.js';
import { swiftPackageDirectory } from './declared-access.js';
import { swiftIsGlobalNameFallbackPlausible } from './name-fallback-visibility.js';
import { swiftExtensionOwnerReader } from './target-siblings.js';
import { canonicalName } from './identifiers.js';
import {
  DEFAULT_SWIFT_MODULE,
  groupSwiftFilesByModule,
  swiftModuleKeysOf,
  swiftModuleSpecOf,
  swiftModuleSpecs,
} from './target-grouping.js';

export type SwiftTypeVisibility = (from: ParsedFile, candidate: SymbolDefinition) => boolean;

/** Unknown access evidence still competes during owner selection, but cannot
 * prove the visibility of a subscript result. */
export function swiftNominalAccess(
  files: readonly ParsedFile[],
  packageRoots: ReadonlySet<string>,
  config: unknown,
) {
  const nominalAccess = new Map<string, string>();
  const testable = new Map<string, ReadonlySet<string>>();
  for (const parsed of files) {
    const facts = parsed.captureSideChannel as SwiftCaptureSideChannel | undefined;
    for (const [line, column, access] of facts?.indexTypeAccess ?? []) {
      nominalAccess.set(`${parsed.filePath}:${line}:${column}`, access);
    }
    if (facts?.testableModules?.length)
      testable.set(parsed.filePath, new Set(facts.testableModules));
  }
  const keysOf = moduleKeysCache(config);
  function visibleNominalAccess(type: SymbolDefinition, from: ParsedFile): boolean | undefined {
    if (from.filePath === type.filePath) return true;
    const at = type.declarationRange;
    const access = nominalAccess.get(`${type.filePath}:${at?.startLine}:${at?.startCol}`);
    if (!access) return undefined;
    if (access === 'private' || access === 'fileprivate') return false;
    if (access === 'public' || access === 'open') return true;
    const own = keysOf(from.filePath);
    const target = keysOf(type.filePath);
    if (target.some((key) => own.includes(key))) return true;
    if (access === 'internal') {
      const imports = testable.get(from.filePath);
      return target.some((key) => imports?.has(swiftModuleSpecOf(key, config)?.name ?? ''));
    }
    if (access !== 'package') return undefined;
    const declaring = swiftPackageDirectory(type.filePath, packageRoots, config);
    return (
      declaring !== undefined &&
      declaring === swiftPackageDirectory(from.filePath, packageRoots, config)
    );
  }
  return { nominalAccess, visibleNominalAccess };
}

/** Compute the current module keys and the imports that expose a name,
 * following scoped re-exports through the same workspace. */
export function swiftVisibleModuleKeys(
  parsedFiles: readonly ParsedFile[],
  resolutionConfig: unknown,
) {
  const specs = swiftModuleSpecs(resolutionConfig);
  if (specs === null) return undefined;

  const keysByName = new Map<string, string[]>();
  for (const spec of specs) {
    if (!spec.importable) continue;
    const keys = keysByName.get(spec.name);
    if (keys === undefined) keysByName.set(spec.name, [spec.key]);
    else if (!keys.includes(spec.key)) keys.push(spec.key);
  }
  const filesByKey = groupSwiftFilesByModule(
    parsedFiles,
    (parsed) => parsed.filePath,
    resolutionConfig,
    { allMemberships: true },
  );
  const reexportsByKey = new Map<string, readonly string[]>();
  const reexportsOf = (key: string, name: string | undefined): readonly string[] => {
    const cacheKey = name === undefined ? key : `${key}\0${name}`;
    let names = reexportsByKey.get(cacheKey);
    if (names === undefined) {
      names = (filesByKey.get(key) ?? []).flatMap((parsed) => importedModules(parsed, true, name));
      reexportsByKey.set(cacheKey, names);
    }
    return names;
  };

  const visibleByFile = new Map<string, ReadonlySet<string>>();
  const visibleKeysOf = (
    from: ParsedFile,
    fromKeys: readonly string[],
    member: string | undefined,
  ): ReadonlySet<string> => {
    const cacheKey = member === undefined ? from.filePath : `${from.filePath}\0${member}`;
    let visible = visibleByFile.get(cacheKey);
    if (visible !== undefined) return visible;
    const keys = new Set(fromKeys);
    const seenNames = new Set<string>();
    const queue = [
      ...importedModules(from, false, member),
      ...fromKeys.flatMap((key) => reexportsOf(key, member)),
    ];
    for (const name of queue) {
      // `queue` grows while it is walked; for-of visits the added names too.
      if (seenNames.has(name)) continue;
      seenNames.add(name);
      for (const key of keysByName.get(name) ?? []) {
        if (keys.has(key)) continue;
        keys.add(key);
        queue.push(...reexportsOf(key, member));
      }
    }
    visible = keys;
    visibleByFile.set(cacheKey, visible);
    return visible;
  };
  return visibleKeysOf;
}

/** Whether `from` can name `candidate`'s type, for the files of one workspace. */
export function swiftTypeVisibility(
  parsedFiles: readonly ParsedFile[],
  resolutionConfig: unknown,
  options?: { readonly exactImports?: boolean },
): SwiftTypeVisibility {
  const visibleKeysOf = swiftVisibleModuleKeys(parsedFiles, resolutionConfig);
  if (!visibleKeysOf) {
    // No module list: the path heuristic the fallback veto uses.
    return (from, candidate) =>
      swiftIsGlobalNameFallbackPlausible({ callerParsed: from, candidate, resolutionConfig });
  }
  const keysOf = moduleKeysCache(resolutionConfig);
  // A key no import can name: `__default__`, a one-file module (discovery may
  // have missed the target that owns it), or a module that is not importable.
  const undecided = (key: string): boolean =>
    key === DEFAULT_SWIFT_MODULE ||
    key.startsWith('file:') ||
    swiftModuleSpecOf(key, resolutionConfig)?.importable === false;

  return (from, candidate) => {
    if (candidate.filePath === from.filePath) return true;
    const fromKeys = keysOf(from.filePath);
    const candidateKeys = keysOf(candidate.filePath);
    // Unknown identity on either side: cannot decide, so count it.
    if (fromKeys[0] === DEFAULT_SWIFT_MODULE || candidateKeys.some(undecided)) return true;
    const visible = visibleKeysOf(
      from,
      fromKeys,
      options?.exactImports ? candidate.qualifiedName?.split('.')[0] : undefined,
    );
    return candidateKeys.some((key) => visible.has(key));
  };
}

/** `swiftModuleKeysOf`, memoized per path for one pass. */
function moduleKeysCache(resolutionConfig: unknown): (filePath: string) => readonly string[] {
  const cache = new Map<string, readonly string[]>();
  return (filePath) => {
    let keys = cache.get(filePath);
    if (keys === undefined) {
      keys = swiftModuleKeysOf(filePath, resolutionConfig);
      cache.set(filePath, keys);
    }
    return keys;
  };
}

/** Where a type is declared: under an `extension`, nested in a type, or at the top level. */
export type TypePlacement = 'nested' | 'top-level' | { readonly extension?: string };

export function swiftFullTypeName(
  candidate: SymbolDefinition,
  placement: TypePlacement,
): string | undefined {
  const name = candidate.qualifiedName?.split('.').map(canonicalName).join('.');
  if (!name || typeof placement === 'string') return name;
  return placement.extension ? `${placement.extension}.${name}` : undefined;
}

/**
 * Which candidate owners an extension's written name can mean (#4461).
 *
 * Members keep only the trailing owner name (`Bar.subscript` for both
 * `extension Bar` and `extension Foo.Bar`), so the name alone matches a
 * top-level `Bar` and a nested `Foo.Bar` alike. The extension header says
 * which: an unqualified name at file scope is a top-level type (or an
 * imported module's), never a nested one; `Foo.Bar` is the type nested in
 * `Foo`; and `Coll.Array` is module `Coll`'s `Array` unless a visible
 * top-level type is named `Coll` (a type shadows a module of the same name).
 * For a declaration nested under an extension, its lexical header supplies
 * the missing prefix of the qualified name. A known header can then be
 * matched against the complete path, including any module qualifier.
 */
export interface SwiftWrittenOwner {
  /** The extended type as written (`Foo.Bar`), or undefined when unknown. */
  readonly of: (parsed: ParsedFile, scope: Scope) => string | undefined;
  /** An absent import table restricts matching to exact type paths in the local target. */
  readonly names: (
    candidate: SymbolDefinition,
    written: string,
    visibleTypes: ReadonlyMap<string, readonly SymbolDefinition[]> | undefined,
  ) => boolean;
}

export function swiftWrittenOwner(
  fileContents: ReadonlyMap<string, string> | undefined,
  resolutionConfig: unknown,
  placementOf: (def: SymbolDefinition) => TypePlacement,
): SwiftWrittenOwner {
  const readers = new WeakMap<ParsedFile, ReturnType<typeof swiftExtensionOwnerReader>>();
  const owners = new WeakMap<Scope, string | undefined>();
  const hasModules = swiftModuleSpecs(resolutionConfig) !== null;
  const keysOf = moduleKeysCache(resolutionConfig);
  const isModuleOf = (moduleName: string, def: SymbolDefinition): boolean => {
    if (!hasModules) return true;
    const keys = keysOf(def.filePath);
    if (keys[0] === DEFAULT_SWIFT_MODULE) return true;
    return keys.some((key) => swiftModuleSpecOf(key, resolutionConfig)?.name === moduleName);
  };
  const namesModule = (
    qualifier: string,
    candidate: SymbolDefinition,
    visibleTypes: ReadonlyMap<string, readonly SymbolDefinition[]>,
  ): boolean =>
    !(visibleTypes.get(qualifier) ?? []).some((def) => placementOf(def) === 'top-level') &&
    isModuleOf(qualifier, candidate);
  return {
    of: (parsed, scope) => {
      if (owners.has(scope)) return owners.get(scope);
      const source = fileContents?.get(parsed.filePath);
      if (source === undefined) return undefined;
      let read = readers.get(parsed);
      if (!read) {
        read = swiftExtensionOwnerReader(source);
        readers.set(parsed, read);
      }
      const owner = read(scope);
      owners.set(scope, owner);
      return owner;
    },
    names: (candidate, written, visibleTypes) => {
      const name = swiftFullTypeName(candidate, placementOf(candidate));
      if (!name) return false;
      if (name === written) return true;
      // An imported type can shadow a module. Wait for the import-aware
      // pass before interpreting the first segment as a module qualifier.
      if (!visibleTypes) return false;
      const dot = written.indexOf('.');
      return (
        dot > 0 &&
        written.slice(dot + 1) === name &&
        namesModule(written.slice(0, dot), candidate, visibleTypes)
      );
    },
  };
}

/** The module names a file imports, or only those it re-exports. */
function importedModules(parsed: ParsedFile, reexportsOnly: boolean, member?: string): string[] {
  const names: string[] = [];
  for (const imp of parsed.parsedImports) {
    if (reexportsOnly && imp.kind !== 'reexport') continue;
    if (
      member !== undefined &&
      imp.kind !== 'namespace' &&
      (!('importedName' in imp) ||
        (imp.importedName !== imp.targetRaw && imp.importedName !== member))
    )
      continue;
    const moduleName = imp.targetRaw?.split('.')[0];
    if (moduleName !== undefined && moduleName !== '') names.push(moduleName);
  }
  return names;
}
