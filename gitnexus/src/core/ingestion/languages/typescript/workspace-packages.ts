/**
 * In-repo `package.json` manifests, as module-resolution input (#2953).
 *
 * A bare specifier (`@acme/telemetry/nest`, `@repo/utils`, `lodash/fp`) names a
 * PACKAGE, not a path, and the manifest is the only thing that says which
 * packages exist and where their entry points are. Without it a resolver can do
 * nothing but guess — which is what the old suffix matcher did, landing
 * `@acme/telemetry/nest` on the repo's only path ending in `nest/index.ts`
 * while `@repo/utils`, a real first-party package, resolved to nothing because
 * its name appears in no file path at all.
 *
 * Both directions come from the same missing input, so both are fixed by
 * reading it: every in-repo `package.json` contributes its `name`, its `exports`
 * map (including subpath patterns), its legacy entry fields, and its `imports`
 * map for `#`-prefixed specifiers.
 */

import fs from 'fs/promises';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import path from 'path';
import { getLanguageFromFilename, SupportedLanguages } from 'gitnexus-shared';
import { declaredExpressFour } from './express-route-version.js';
import type { TsPathMapping } from './tsconfig.js';
import { declaredCompilerHost, versionedTypes } from './types-versions.js';
import { createRequire, isBuiltin } from 'node:module';
import type Parser from 'tree-sitter';

import { isHardcodedIgnoredDirectoryAtPath } from '../../../../config/ignore-service.js';
import { logger } from '../../../logger.js';
import { isArrayElementIndex } from '../../utils/ecmascript-literals.js';
import {
  type FileResolutionOptions,
  NODE_REQUIRE_EXTENSIONS,
  NODE_SCRIPT_EXTENSIONS,
  NODE_TYPE_EXTENSIONS,
  NODE_TS_EXTENSIONS,
  matchTsPath,
  scriptExtension,
  resolveExtensionProbes,
  resolveFile,
} from './file-candidates.js';

// `js-yaml` is CJS; the rest of this repository reaches it the same way
// (`core/group/config-parser.ts`, `cli/group.ts`).
const _require = createRequire(import.meta.url);
const yaml = _require('js-yaml') as typeof import('js-yaml');

/** Conditions apply to a single use of a specifier, including inside mixed modules. */
export interface PackageConditions {
  readonly loader: 'import' | 'require';
  readonly typescript: boolean;
  readonly nativeScript?: boolean;
  readonly node: boolean;
  readonly custom?: readonly string[];
  readonly moduleSuffixes?: readonly string[];
  readonly allowJs?: boolean;
  readonly resolvePackageJsonImports?: boolean;
  readonly resolvePackageJsonExports?: boolean;
  readonly selfReferenceFrom?: string;
  /** Legacy projects still have a consumer. A blocked private redirect
   * must also stop any subsequent fallback in the importing package. */
  readonly compilerLookup?: {
    readonly fromFile: string;
    readonly redirects?: { incomplete: boolean };
  };
}

const DEFAULT_PACKAGE_CONDITIONS: PackageConditions = {
  loader: 'import',
  typescript: true,
  node: true,
};

/** A private import can point to a package. Such a name is never a local file path. */
type PackageStem = string | { readonly package: string } | null | { readonly incomplete: true };
type PackageFileTarget = {
  readonly dir?: string;
  readonly literal: string;
  /** Undefined permits the next array entry. Null blocks URL resolution. */
  readonly urlPath: string | null | undefined;
};
/** Retain ordered conditions separately from array alternatives. Node treats
 * null inside an array differently from a selected null condition. */
type PackageTarget =
  | PackageStem
  | { readonly invalid: true }
  | PackageFileTarget
  | { readonly conditions: readonly [string, PackageTarget][] }
  | { readonly alternatives: readonly PackageTarget[] };
type SubpathMap = ReadonlyMap<string, readonly PackageTarget[]>;

type InstalledFile = { readonly source: string; readonly runtime: string | null } | null;

// A directory may belong to the workspace only for TypeScript's physical lookup.
type WorkspaceLink = boolean | 'compiler';

/** An occupied directory can shadow the workspace. A sibling file can
 * also be selected before directory lookup, including without a link. */
interface InstalledEntry {
  readonly workspace?: WorkspaceLink;
  readonly files: ReadonlyMap<string, InstalledFile>;
}

/** One in-repo package. */
export interface NodeWorkspacePackage {
  /** Repo-relative directory holding the `package.json` (`''` for the root). */
  readonly dir: string;
  /**
   * The declared `exports["."]` target, if present, occupies the first entry.
   * Otherwise the package uses legacy `module` / `main` / `types` stems.
   *
   * A published `dist/...` entry simply fails to match an indexed source file
   * (build output is not indexed) and the next candidate is tried, which is why
   * the conventional fallbacks stay at the end rather than being a guess: they
   * are what the package resolves to when it is consumed from source, which in
   * a workspace it always is.
   */
  readonly entries: readonly PackageTarget[];
  /** Native Node retains the exact main filename, including its extension. */
  readonly nodeMain?: string;
  /** TypeScript reads typings before types when resolving without exports. */
  readonly typings?: string;
  /** Ordered compiler paths used only when no exports map is active. */
  readonly typesVersions?: readonly TsPathMapping[];
  /** A root-only exports declaration still closes the package's other paths. */
  readonly declaresExports?: true;
  /** A direct node_modules link makes the repository root a dependency of child packages. */
  readonly linkedRoot?: true;
  /** Importing scopes with files or directories that affect this package. */
  readonly installations?: ReadonlyMap<string, InstalledEntry>;
  /**
   * Declared `exports` subpaths, specifier suffix -> repo-relative targets.
   * Keys are as written minus the leading `./`, so `"./nest"` is stored `nest`;
   * a pattern key keeps its `*` (`"./features/*"` -> `features/*`).
   */
  readonly subpathExports: SubpathMap;
  /** Declared `imports` map, `#name` -> repo-relative targets. */
  readonly subpathImports: SubpathMap;
}

export interface NodeWorkspacePackages {
  /**
   * Directories whose manifest declares `express`, each with whether that declaration admits
   * Express 4 only. `require('express')` resolves upward from the importing file, so the
   * nearest declaring manifest decides, whichever manifests sit between it and the file.
   */
  readonly expressDirs?: ReadonlyMap<string, boolean>;
  /** Nearest consumer declaration that constrains the package-resolution host. */
  readonly compilerHosts?: ReadonlyMap<string, boolean>;
  /** Package name (`@repo/utils`, `utils`) -> that package. */
  readonly byName: ReadonlyMap<string, NodeWorkspacePackage>;
  /** Importing directories with a linked installation parent we cannot inspect. */
  readonly opaqueInstallations?: ReadonlySet<string>;
  /** Nearest package.json controls format. An unspecified type still ends the parent scope. */
  readonly packageModules?: ReadonlyMap<string, boolean | undefined>;
  /** Private imports belong to a directory, including unnamed and non-workspace packages. */
  readonly packageImports?: ReadonlyMap<string, SubpathMap>;
  /** CommonJS directory entries, including unnamed packages. A null entry blocks a malformed manifest. */
  readonly directoryMains?: ReadonlyMap<string, string | null>;
  /** TypeScript can select an unnamed nested package's typings before its main. */
  readonly directoryTypings?: ReadonlyMap<string, string>;
}

const SCAN_MAX_DIRS = 20_000;
const SCAN_MAX_DEPTH = 24;

/** Only directories omitted by the bounded workspace-name discovery need extra format probes. */
interface PackageFormatFrontier {
  readonly repoRoot: string;
  readonly roots: ReadonlySet<string>;
  readonly declarations: Map<string, UnscannedPackage | null>;
  readonly cacheLimit: number;
}

/** What the nearest manifest of a directory beyond the scan says about its files. */
interface UnscannedPackage {
  readonly esm: boolean | undefined;
  readonly main?: string | null;
  readonly typings?: string;
  readonly imports?: SubpathMap;
  /** The manifest's Express declaration, as `declaredExpressFour` reads it. */
  readonly express: boolean | undefined;
  readonly compilerHost?: boolean;
}
const formatsBeyondScan = new WeakMap<NodeWorkspacePackages, PackageFormatFrontier>();

function declaredModuleFormat(type: unknown): boolean | undefined {
  if (type === 'module') return true;
  return type === 'commonjs' ? false : undefined;
}

/** Mirrors the directory walk: read only a regular, in-repo manifest and skip absent inputs. */
function readUnscannedPackage(repoRoot: string, directory: string): UnscannedPackage | null {
  const manifest = path.join(repoRoot, directory, 'package.json');
  try {
    const fd = openSync(
      manifest,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    try {
      const opened = fstatSync(fd, { bigint: true });
      if (!opened.isFile() || realpathSync.native(manifest) !== manifest) return null;
      // Match the canonical directory entry to the opened file, including on Windows
      // where O_NOFOLLOW is unavailable. Read through that same descriptor.
      const entry = lstatSync(manifest, { bigint: true });
      if (!entry.isFile() || entry.dev !== opened.dev || entry.ino !== opened.ino) return null;
      const contents = parseManifestObject(readFileSync(fd, 'utf8'));
      return {
        esm: declaredModuleFormat(contents.type),
        main: directoryMain(contents, directory),
        ...declaredTypings(contents, directory),
        express: declaredExpressFour(contents),
        compilerHost: declaredCompilerHost(contents),
        imports: collectImports(contents.imports, directory),
      };
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    // A malformed manifest still ends the enclosing package's scope.
    return error instanceof SyntaxError ? { esm: undefined, main: null, express: undefined } : null;
  }
}

/** The nearest manifest at or above `directory`, below the scan, that `accept` takes. */
function packageBeyondScan(
  directory: string,
  frontier: PackageFormatFrontier,
  accept: (declared: UnscannedPackage, candidate: string) => boolean = () => true,
): UnscannedPackage | null {
  if (!directory || path.isAbsolute(directory)) return null;
  const ancestors = [directory];
  let dir = directory;
  while (!frontier.roots.has(dir)) {
    if (dir === '.') return null;
    dir = path.posix.dirname(dir);
    ancestors.push(dir);
  }
  // The scan supplies canonical repo-relative paths. Standalone callers must stay inside
  // the same source tree, including the walk's directory and symlink exclusions.
  if (path.posix.normalize(directory) !== directory || directory.includes('\\')) return null;
  if (
    ancestors.some((candidate) =>
      isHardcodedIgnoredDirectoryAtPath(frontier.repoRoot, path.join(frontier.repoRoot, candidate)),
    )
  )
    return null;

  for (const candidate of ancestors) {
    let declared = frontier.declarations.get(candidate);
    if (declared === undefined) {
      declared = readUnscannedPackage(frontier.repoRoot, candidate);
      if (frontier.declarations.size >= frontier.cacheLimit) {
        frontier.declarations.delete(frontier.declarations.keys().next().value!);
      }
      frontier.declarations.set(candidate, declared);
    }
    if (declared !== null && accept(declared, candidate)) return declared;
  }
  return null;
}

function nearestPackageDirectory(file: string, modules: ReadonlyMap<string, unknown>): string {
  let directory = file;
  for (;;) {
    const slash = directory.lastIndexOf('/');
    directory = slash === -1 ? '' : directory.slice(0, slash);
    if (!directory || modules.has(directory)) return directory;
  }
}

/** True for module, false for commonjs, undefined without an explicit type. */
export function nodePackageType(
  file: string,
  packages?: NodeWorkspacePackages | null,
): boolean | undefined {
  if (!packages?.packageModules) return undefined;
  const frontier = formatsBeyondScan.get(packages);
  if (frontier) {
    const declared = packageBeyondScan(path.posix.dirname(file), frontier);
    if (declared !== null) return declared.esm;
  }
  return packages.packageModules.get(nearestPackageDirectory(file, packages.packageModules));
}

/** Node uses the nearest package.json, including unnamed packages. */
export function nodePackageIsEsm(file: string, packages?: NodeWorkspacePackages | null): boolean {
  return nodePackageType(file, packages) === true;
}

/** A nearer manifest without an imports map blocks the enclosing package's private names. */
export function nodePackageImports(
  file: string,
  packages: NodeWorkspacePackages,
): SubpathMap | undefined {
  const frontier = formatsBeyondScan.get(packages);
  if (frontier) {
    const declared = packageBeyondScan(path.posix.dirname(file), frontier);
    if (declared !== null) return declared.imports;
  }
  if (!packages.packageModules) return owningPackage(file, packages)?.subpathImports;
  return packages.packageImports?.get(nearestPackageDirectory(file, packages.packageModules));
}

/**
 * Whether the Express a file imports is Express 4. `require('express')` resolves upward from the
 * file, so the nearest manifest that declares `express` (any version) decides, whichever
 * manifests lie between; none declaring it means not Express 4.
 */
export function importsExpressFour(file: string, resolutionConfig: unknown): boolean {
  const config = resolutionConfig as { nodeWorkspacePackages?: NodeWorkspacePackages } | undefined;
  const packages = config?.nodeWorkspacePackages;
  if (!packages?.expressDirs) return false;
  const frontier = formatsBeyondScan.get(packages);
  const declared =
    frontier &&
    packageBeyondScan(path.posix.dirname(file), frontier, (found) => found.express !== undefined);
  if (declared) return declared.express === true;
  let dir = file;
  for (;;) {
    const slash = dir.lastIndexOf('/');
    dir = slash < 0 ? '' : dir.slice(0, slash);
    const four = packages.expressDirs.get(dir);
    if (four !== undefined || !dir) return four === true;
  }
}

/**
 * The package name a bare specifier addresses, or `null` when the specifier
 * names a path rather than a package.
 *
 * `@acme/telemetry/nest` -> `@acme/telemetry`, `lodash/fp` -> `lodash`.
 */
export function nodePackageNameOf(specifier: string): string | null {
  if (specifier === '' || specifier.startsWith('.') || specifier.startsWith('/')) return null;
  if (specifier.startsWith('#')) return null;
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 && parts[0].length > 1 && parts[1] !== ''
      ? `${parts[0]}/${parts[1]}`
      : null;
  }
  return specifier.split('/')[0] || null;
}

/** The in-repo package whose directory most closely contains `filePath`. */
export function owningPackage(
  filePath: string,
  packages: NodeWorkspacePackages | null | undefined,
): NodeWorkspacePackage | null {
  if (!packages) return null;
  let best: NodeWorkspacePackage | null = null;
  for (const pkg of packages.byName.values()) {
    const inside = pkg.dir === '' || filePath.startsWith(`${pkg.dir}/`);
    if (inside && (best === null || pkg.dir.length > best.dir.length)) best = pkg;
  }
  return best;
}

function mainProbePath(value: string) {
  // The repository root is encoded as an empty path. Normalizing it to
  // "." would send a parent-directory lookup back to the child's index.
  if (!value || !directoryRequest.test(value)) return value;
  return path.posix.normalize(value).replace(/\/$/, '');
}

/** Both loaders use legacy main resolution for the package root. A missing
 * main falls back to index, never the compiler or bundler entry fields. */
function resolveNativePackageRoot(
  pkg: Pick<NodeWorkspacePackage, 'nodeMain' | 'dir'>,
  files: ReadonlySet<string>,
  linkedDir: string,
  loader: PackageConditions['loader'],
) {
  if (pkg.nodeMain !== undefined) {
    const main = mainProbePath(pkg.nodeMain);
    // A target outside the linked package depends on its installation layout.
    if (linkedDir && main !== linkedDir && !main.startsWith(linkedDir + '/')) return null;
    // A main of ".." can point back to the workspace link. Its physical
    // sibling (e.g. packages/lib.js) is outside the linked package.
    const hit =
      main === linkedDir
        ? resolveNativeIndex(linkedDir, files)
        : resolveFile(main, files, {
            typescript: false,
            extensions: NODE_REQUIRE_EXTENSIONS,
          });
    // Native import appends the inferred extension to the original URL.
    // For "./lib/" the probe can select lib.js, but the URL names lib/.js.
    // A missing file there ends lookup, even when lib/index.js exists.
    if (loader === 'import' && main !== pkg.nodeMain && hit?.startsWith(main + '.')) {
      const target = path.posix.normalize(pkg.nodeMain + hit.slice(main.length));
      return files.has(target) ? target : null;
    }
    if (hit !== null) return hit;
  }
  return resolveNativeIndex(pkg.dir, files);
}

function resolveNativeIndex(dir: string, files: ReadonlySet<string>) {
  return resolveExtensionProbes(joinRepoPath(dir, 'index'), NODE_REQUIRE_EXTENSIONS, files);
}

// An explicit Node URL is reserved. A bare name may be an application
// package when the host uses bundler resolution.
function isNodeBuiltin(specifier: string, conditions: PackageConditions) {
  return specifier.startsWith('node:') || (conditions.node && isBuiltin(specifier));
}

/**
 * Resolve a bare specifier that names an in-repo package.
 *
 * `null` means the specifier names no in-repo package — an external dependency,
 * whose correct in-repo resolution is nothing — or names one that does not
 * export the requested subpath.
 */
export function resolveNodeWorkspaceImport(
  specifier: string,
  packages: NodeWorkspacePackages | null | undefined,
  allFiles: ReadonlySet<string>,
  conditions: PackageConditions = DEFAULT_PACKAGE_CONDITIONS,
  projectFiles?: FileResolutionOptions,
): string | null {
  if (!packages) return null;
  const packageName = nodePackageNameOf(specifier);
  if (packageName === null || isNodeBuiltin(specifier, conditions)) return null;
  const pkg = packages.byName.get(packageName);
  if (!pkg) return null;
  const suffix = specifier.slice(packageName.length);
  const self =
    (!pkg.dir ||
      pkg.installations ||
      packages.opaqueInstallations ||
      conditions.resolvePackageJsonExports === false) &&
    isSelfReference(pkg, packages, conditions.selfReferenceFrom);
  const boundary = installationBoundary(
    packageName,
    conditions.compilerLookup?.fromFile ?? conditions.selfReferenceFrom ?? '',
    packages.opaqueInstallations,
  );
  const installed = installedWorkspace(pkg, conditions, boundary);
  const external = !self && installed === false;
  const visible = packageVisible(pkg, conditions, suffix, self || installed === true);

  if (!external && visible && useLegacyPackageEntry(pkg, suffix, conditions, self))
    return resolveLegacyPackage(
      pkg,
      packageName,
      suffix,
      packages,
      allFiles,
      conditions,
      projectFiles,
    );
  // A file in a nearer node_modules precedes the outer package. In
  // the same directory, the exports map wins over any sibling.
  const direct =
    !self && pkg.installations && !suffix && (!conditions.node || conditions.loader === 'require');
  const file = direct ? nearerLinkFile(pkg, conditions, allFiles, boundary) : undefined;
  if (file !== undefined) return file;
  // A closer direct file wins before an excluded installation, but an
  // inferred script must not displace a possible outer declaration.
  if (external) return blockedVersionedLookup(conditions);
  const exported = visible
    ? resolveWorkspaceExport(pkg, suffix.slice(1), allFiles, conditions, projectFiles)
    : null;
  if (!direct || !conditions.typescript || (exported && !/\.[cm]?jsx?$/.test(exported)))
    return exported;
  const script = nearerLinkFile(pkg, conditions, allFiles, boundary, NODE_SCRIPT_EXTENSIONS);
  return script === undefined ? exported : script;
}

function resolveWorkspaceExport(
  pkg: NodeWorkspacePackage,
  subpath: string,
  allFiles: ReadonlySet<string>,
  conditions: PackageConditions,
  projectFiles?: FileResolutionOptions,
) {
  const stems = entryStemsFor(pkg, subpath, conditions);
  const selected = resolveExportStems(
    stems,
    pkg.declaresExports === true,
    allFiles,
    conditions,
    projectFiles,
  );
  // Native loaders select the exported URL even when the file is missing from the index.
  // Only source workspaces may use a discovered entry for an active root export.
  if (
    selected !== undefined ||
    conditions.nativeScript ||
    !pkg.declaresExports ||
    subpath !== '' ||
    !stems.length
  )
    return selected ?? null;
  for (const entry of pkg.entries.slice(1)) {
    if (typeof entry !== 'string') continue;
    const hit = resolveFile(entry, allFiles, conditions);
    if (hit !== null) return hit;
  }
  return null;
}

function useLegacyPackageEntry(
  pkg: NodeWorkspacePackage,
  suffix: string,
  conditions: PackageConditions,
  self: boolean,
) {
  if (!self && conditions.resolvePackageJsonExports === false) return true;
  return !pkg.declaresExports && (suffix.length < 2 || !pkg.subpathExports.size);
}

function packageVisible(
  pkg: NodeWorkspacePackage,
  conditions: PackageConditions,
  suffix: string,
  linkedOrSelf: boolean,
) {
  // Workspace members are addressable from source. The root needs an
  // installed link unless its exports map supplies a self-reference.
  if (pkg.declaresExports && suffix === '/' && !conditions.typescript) return false;
  if (pkg.dir || pkg.linkedRoot || linkedOrSelf) return true;
  // Standalone lookups without an importer can still inspect root exports.
  return (
    pkg.declaresExports === true &&
    !conditions.selfReferenceFrom &&
    conditions.resolvePackageJsonExports !== false
  );
}

// A linked node_modules or scope can hide an otherwise visible package.
// Keep one marker for the parent and let verified nearer entries take priority.
const opaqueInstallation: InstalledEntry = { workspace: false, files: new Map() };
function installationBoundary(name: string, from: string, parents?: ReadonlySet<string>) {
  if (!parents) return;
  const scope = name.startsWith('@') ? name.slice(0, name.indexOf('/')) : '';
  do {
    from = from.slice(0, Math.max(0, from.lastIndexOf('/')));
    const modules = from ? from + '/node_modules' : 'node_modules';
    if (parents.has(modules) || (scope && parents.has(modules + '/' + scope))) return from.length;
  } while (from);
}

function installedWorkspace(
  pkg: NodeWorkspacePackage,
  conditions: PackageConditions,
  boundary?: number,
) {
  const owner = installedEntry(pkg, conditions, undefined, boundary)?.workspace;
  return owner === 'compiler' ? conditions.typescript : owner;
}

// Search from the importer. A nearer package hides outer siblings, while
// a folder containing only files matters only for direct file probes.
function installedEntry(
  pkg: NodeWorkspacePackage,
  conditions: PackageConditions,
  extensions?: readonly string[],
  boundary?: number,
) {
  const entries = pkg.installations;
  if (!entries) return boundary === undefined ? undefined : opaqueInstallation;
  let from = conditions.compilerLookup?.fromFile ?? conditions.selfReferenceFrom ?? '';
  do {
    from = nearestPackageDirectory(from, entries);
    if (boundary !== undefined && from.length <= boundary) return opaqueInstallation;
    const entry = entries.get(from);
    if (!entry || entry.workspace !== undefined) return entry;
    if (
      extensions &&
      resolveExtensionProbes('', extensions, entry.files, conditions.moduleSuffixes)
    )
      return entry;
  } while (from);
}

function nearerLinkFile(
  pkg: NodeWorkspacePackage,
  conditions: PackageConditions,
  files: ReadonlySet<string>,
  boundary: number | undefined,
  extensions: readonly string[] = conditions.typescript ? NODE_TYPE_EXTENSIONS : nativeFiles,
) {
  const entry = installedEntry(pkg, conditions, extensions, boundary);
  if (!entry) return;
  // CommonJS tries the file as written before appending an extension.
  // The compiler and native ESM never use this file probe for a package.
  if (!conditions.typescript && conditions.loader === 'require' && entry.files.has(''))
    return selectedLinkFile(entry.files.get(''), files, conditions);
  if (entry.workspace !== undefined) return;
  const extension = resolveExtensionProbes('', extensions, entry.files, conditions.moduleSuffixes);
  if (extension) return selectedLinkFile(entry.files.get(extension), files, conditions);
}

function selectedLinkFile(
  file: InstalledFile | undefined,
  files: ReadonlySet<string>,
  conditions: PackageConditions,
) {
  const target = conditions.typescript ? file?.source : file?.runtime;
  if (target && files.has(target)) return target;
  return blockedVersionedLookup(conditions);
}

const nativeFiles = [...NODE_REQUIRE_EXTENSIONS, '.node'];

function nativeLinkFile(
  pkg: NodeWorkspacePackage,
  main: string | undefined,
  conditions: PackageConditions,
  files: ReadonlySet<string>,
) {
  const loader = conditions.loader;
  const siblings = installedEntry(
    pkg,
    conditions,
    loader === 'require' ? nativeFiles : undefined,
  )?.files;
  if (!siblings) return;
  const extension = resolveExtensionProbes('', nativeFiles, siblings);
  if (!extension) return;
  if (loader === 'require') return selectedLinkFile(siblings.get(extension), files, conditions);
  // The ESM legacy-main algorithm appends the chosen suffix to the URL
  // as written. A main of "." and a sibling .js select the URL .../..js.
  if (main !== undefined && mainProbePath(main) === pkg.dir) {
    const target = path.posix.normalize(main + extension);
    return files.has(target) ? target : null;
  }
}

function resolvePackageRootWithoutExports(
  pkg: NodeWorkspacePackage,
  packages: NodeWorkspacePackages,
  files: ReadonlySet<string>,
  conditions: PackageConditions,
  suffix: string,
  projectFiles?: FileResolutionOptions,
) {
  if (conditions.nativeScript) {
    // import 'pkg/' requests a directory, not the package entry point.
    if (suffix && conditions.loader === 'import') return null;
    const main = packages.directoryMains?.get(pkg.dir);
    if (main === null) return null;
    const selected = suffix ? undefined : nativeLinkFile(pkg, main, conditions, files);
    if (selected !== undefined) return selected;
    return resolveNativePackageRoot(
      { dir: pkg.dir, nodeMain: main ?? pkg.nodeMain },
      files,
      pkg.dir,
      conditions.loader,
    );
  }
  // With no map to consult, the compiler uses the same directory lookup
  // as when exports are disabled. A workspace may only have source files.
  if (conditions.typescript) {
    const target = resolveCompilerDirectory(pkg, files, conditions);
    if (target !== null) return target;
  }
  // The compiler already probed the implicit index as a file. Reusing it
  // as a directory stem would accept an undeclared index/index.ts.
  const index = conditions.typescript ? joinRepoPath(pkg.dir, 'index') : undefined;
  const stems = pkg.entries.filter(
    (entry): entry is string => typeof entry === 'string' && entry !== index,
  );
  return resolveExportStems(stems, false, files, conditions, projectFiles) ?? null;
}

/** Bundler still consults the nearest package's own exports by name. */
function isSelfReference(
  pkg: NodeWorkspacePackage,
  packages: NodeWorkspacePackages,
  from: string | undefined,
): boolean {
  if (!pkg.declaresExports || !from) return false;
  const frontier = formatsBeyondScan.get(packages);
  if (frontier && packageBeyondScan(path.posix.dirname(from), frontier)) return false;
  if (!packages.packageModules) return owningPackage(from, packages) === pkg;
  return nearestPackageDirectory(from, packages.packageModules) === pkg.dir;
}

function compatibleCompilerHost(packages: NodeWorkspacePackages, file = '') {
  const hosts = packages.compilerHosts;
  const frontier = formatsBeyondScan.get(packages);
  const local =
    frontier &&
    packageBeyondScan(
      path.posix.dirname(file),
      frontier,
      (found) => found.compilerHost !== undefined,
    );
  const host = local?.compilerHost ?? hosts?.get(nearestPackageDirectory(file, hosts));
  return host !== false;
}

/** A package without an active exports map uses the importing host's file rules. */
function resolveLegacyPackage(
  pkg: NodeWorkspacePackage,
  name: string,
  suffix: string,
  packages: NodeWorkspacePackages,
  files: ReadonlySet<string>,
  conditions: PackageConditions,
  projectFiles?: FileResolutionOptions,
): string | null {
  const subpath = suffix.slice(1);
  const overrides = conditions.typescript && (pkg.typesVersions || (!suffix && pkg.installations));
  if (overrides) {
    const consumer = conditions.compilerLookup?.fromFile ?? conditions.selfReferenceFrom;
    if (pkg.typesVersions && !compatibleCompilerHost(packages, consumer))
      return blockedVersionedLookup(conditions);
    const preferred = resolveVersionedEntry(pkg, subpath, files, conditions, true, packages);
    if (preferred !== undefined) return preferred;
  }
  const ordinary = resolvePackageEntry(
    pkg,
    name,
    suffix,
    packages,
    files,
    conditions,
    projectFiles,
  );
  if (!overrides || (ordinary && !/\.[cm]?jsx?$/.test(ordinary))) return ordinary;
  // Only after all typed paths miss does the compiler consult implicit
  // scripts, using main instead of a declaration as the root key.
  const script = resolveVersionedEntry(pkg, subpath, files, conditions, false, packages);
  return script === undefined ? ordinary : script;
}

function blockedVersionedLookup(conditions: PackageConditions) {
  const redirects = conditions.compilerLookup?.redirects;
  if (redirects) redirects.incomplete = true;
  return null;
}

function resolvePackageEntry(
  pkg: NodeWorkspacePackage,
  name: string,
  suffix: string,
  packages: NodeWorkspacePackages,
  files: ReadonlySet<string>,
  conditions: PackageConditions,
  projectFiles?: FileResolutionOptions,
) {
  const subpath = suffix.slice(1);
  if (!subpath) {
    if (conditions.resolvePackageJsonExports === false)
      return resolveCompilerDirectory(pkg, files, conditions);
    return resolvePackageRootWithoutExports(pkg, packages, files, conditions, suffix, projectFiles);
  }
  if (conditions.nativeScript)
    return resolveNativeSubpath(pkg, subpath, packages, files, conditions);
  if (!conditions.typescript)
    return resolveFile(joinRepoPath(pkg.dir, subpath), files, projectFiles ?? conditions);
  // The compiler normalizes filesystem segments under node_modules. Only
  // the same linked package can establish the resulting file's ownership.
  const relative = compilerPackageSubpath(name, subpath);
  if (relative === undefined) return null;
  if (!relative) return resolveCompilerDirectory(pkg, files, conditions);
  return resolveUnmappedSubpath(pkg, relative, packages, files, conditions, projectFiles);
}

function compilerPackageSubpath(name: string, subpath: string) {
  if (!/(?:^|\/)\.{0,2}(?:\/|$)/.test(subpath)) return subpath;
  const normalized = path.posix.join(name, subpath).replace(/\/$/, '');
  if (normalized === name) return '';
  if (normalized.startsWith(name + '/')) return normalized.slice(name.length + 1);
}

/** Only the declared path can select a literal declaration through a
 * wildcard. The scan uses these same targets to retain conflicting siblings. */
export function* versionedDirectoryTargets(
  pkg: NodeWorkspacePackage,
  dir: string,
  declared?: string | null,
  redirects?: ReturnType<typeof versionedIndex>,
) {
  if (!pkg.typesVersions?.length) return;
  const specifier = declared ? path.posix.relative(dir, declared) : 'index';
  if (specifier === '..' || specifier.startsWith('../')) return;
  const match = redirects?.index ?? matchTsPath(specifier, pkg.typesVersions);
  if (!match) return;
  for (const target of match.targets) {
    // Each alternative can reopen the entire index list. Count even
    // rejected paths before normalizing the next substitution.
    if (redirects && ++redirects.attempts > NESTED_PATH_LIMIT) return;
    const entry = versionedSubpath(target, match.stem, pkg.dir, dir);
    if (entry !== undefined)
      yield {
        entry,
        literalFirst: scriptExtension(target) !== '' || scriptExtension(entry).startsWith('.d.'),
      };
  }
}

const NESTED_PATH_LIMIT = 256;

function versionedOptions(
  conditions: PackageConditions,
  typescript: boolean,
  esm: boolean | undefined,
) {
  return {
    exact: esm && conditions.node && conditions.loader === 'import',
    typescript,
    substituteDeclarations: true,
    moduleSuffixes: conditions.moduleSuffixes,
    extensions: typescript ? NODE_TYPE_EXTENSIONS : NODE_SCRIPT_EXTENSIONS,
  };
}

/** A directory mapping is a plain path inside its own package. Node's
 * ESM extension rule applies when both the site and the package are ESM. */
function resolveVersionedDirectory(
  pkg: NodeWorkspacePackage,
  dir: string,
  files: ReadonlySet<string>,
  conditions: PackageConditions,
  options: ReturnType<typeof versionedOptions>,
  redirects?: ReturnType<typeof versionedIndex>,
) {
  const root = options.typescript ? (pkg.typings ?? pkg.nodeMain) : pkg.nodeMain;
  const declared = !redirects && dir === pkg.dir ? root : undefined;
  for (const { entry, literalFirst } of versionedDirectoryTargets(pkg, dir, declared, redirects)) {
    if (options.exact && (entry === pkg.dir || entry.endsWith('/'))) continue;
    const hit = resolveCompilerEntry(entry, pkg.dir, files, { ...options, literalFirst });
    if (hit) return hit;
  }
  if (redirects && redirects.attempts > NESTED_PATH_LIMIT)
    return blockedVersionedLookup(conditions);
}

// A broad fallback list can multiply work at every missing directory. If a
// small inventory is cheaper, prove which directories exist before trying
// their indexes. Normal lookups and large repositories never scan the set.
function versionedDirectories(files: ReadonlySet<string>, alternatives: number) {
  if (alternatives <= NESTED_PATH_LIMIT || files.size > NESTED_PATH_LIMIT) return;
  const directories = new Set<string>();
  for (const file of files) {
    let slash = file.lastIndexOf('/');
    while (slash > 0) {
      const directory = file.slice(0, slash);
      if (directories.has(directory)) break;
      directories.add(directory);
      if (directories.size > NESTED_PATH_LIMIT) return;
      slash = file.lastIndexOf('/', slash - 1);
    }
  }
  return directories;
}

export function versionedSubpath(
  target: string,
  stem: string | null,
  dir: string,
  directory?: string,
) {
  const normalized = path.posix.join(
    directory ?? dir,
    stem === null ? target : substituteStar(target, stem),
  );
  const entry = directory === undefined ? normalized.replace(/\/$/u, '') : normalized;
  if (dir) return entry === dir || entry.startsWith(dir + '/') ? entry : undefined;
  if (entry !== '..' && !entry.startsWith('../') && !path.posix.isAbsolute(entry)) return entry;
}

// A file substitution wins immediately. A directory's mapped index precedes
// its conventional index, even under NodeNext's exact ESM lookup.
function shouldRedirectIndex(
  entry: string,
  hit: string | null,
  redirects: ReturnType<typeof versionedIndex>,
) {
  if (!redirects) return false;
  return hit
    ? hit.startsWith(entry + '/')
    : !redirects.directories || redirects.directories.has(entry);
}

function versionedIndex(
  paths: readonly TsPathMapping[],
  files: ReadonlySet<string>,
  alternatives: number,
) {
  const index = matchTsPath('index', paths);
  if (!index?.targets.length) return;
  const directories = versionedDirectories(files, alternatives * index.targets.length);
  return { attempts: 0, index, directories };
}

function resolveCompilerOverride(
  pkg: NodeWorkspacePackage,
  files: ReadonlySet<string>,
  conditions: PackageConditions,
  options: ReturnType<typeof versionedOptions>,
) {
  const direct = !conditions.node || conditions.loader === 'require';
  const entry = options.typescript ? (pkg.typings ?? pkg.nodeMain) : pkg.nodeMain;
  const siblings = installedEntry(pkg, conditions, direct ? options.extensions : undefined)?.files;
  // A root manifest resolves "." to ".", whereas its repository directory
  // is stored as "". Preserve "./" as an explicit directory request.
  const probe =
    siblings && (direct || (!options.exact && entry === (pkg.dir || '.')))
      ? resolveExtensionProbes('', options.extensions, siblings, options.moduleSuffixes)
      : null;
  // A bare file wins before consulting the package. ESM can only reach
  // the sibling via the declared entry, after any versioned mapping.
  if (!direct || !probe) {
    const mapped = resolveVersionedDirectory(pkg, pkg.dir, files, conditions, options);
    if (mapped !== undefined) return mapped;
  }
  if (!probe) return;
  return selectedLinkFile(siblings?.get(probe), files, conditions);
}

function resolveVersionedEntry(
  pkg: NodeWorkspacePackage,
  subpath: string,
  files: ReadonlySet<string>,
  conditions: PackageConditions,
  typescript: boolean,
  packages: NodeWorkspacePackages,
) {
  const directory = versionedOptions(conditions, typescript, packages.packageModules?.get(pkg.dir));
  if (!subpath) return resolveCompilerOverride(pkg, files, conditions, directory);
  if (!pkg.typesVersions?.length) return;
  // Match the requested text before normalizing its substitution.
  const match = matchTsPath(subpath, pkg.typesVersions);
  if (!match) return;
  const redirects = versionedIndex(pkg.typesVersions, files, match.targets.length);
  const options = {
    ...directory,
    exact: conditions.node && conditions.loader === 'import',
  };
  for (const target of match.targets) {
    const entry = versionedSubpath(target, match.stem, pkg.dir);
    if (entry === undefined) continue;
    const hit = resolveCompilerEntry(entry, pkg.dir, files, {
      ...options,
      literalFirst: scriptExtension(target) !== '',
    });
    if (shouldRedirectIndex(entry, hit, redirects)) {
      const nested = resolveVersionedDirectory(pkg, entry, files, conditions, directory, redirects);
      if (nested !== undefined) return nested;
    }
    if (hit) return hit;
  }
}

function resolveCompilerEntry(
  entry: string,
  linkedDir: string,
  files: ReadonlySet<string>,
  options: FileResolutionOptions & { extensions: readonly string[] },
) {
  // A link exposes its own index, never a sibling of the physical package.
  // Inside the link, "./" requires a directory while "." permits a file.
  if (linkedDir && entry !== linkedDir && !entry.startsWith(linkedDir + '/')) return null;
  if (entry === linkedDir || entry.endsWith('/')) {
    return resolveExtensionProbes(
      path.posix.join(entry, 'index'),
      options.extensions,
      files,
      options.moduleSuffixes,
    );
  }
  return resolveFile(entry, files, options);
}

/** A declared entry gets its own extension search even for an ESM subpath.
 * Only an implicit index needs an extensionless lookup at the import site. */
function resolveCompilerDirectory(
  pkg: {
    dir: string;
    typings?: string | null;
    nodeMain?: string | null;
  },
  files: ReadonlySet<string>,
  { moduleSuffixes, exact }: FileResolutionOptions,
  sibling?: string,
  linkedDir = pkg.dir,
) {
  const options = { typescript: true, moduleSuffixes, extensions: NODE_TS_EXTENSIONS };
  // An out-of-package typings field blocks TypeScript substitution on main.
  // The runtime main is still eligible on the second, script-only pass.
  const { typings: entry = pkg.nodeMain } = pkg;
  const declaration = entry && scriptExtension(entry).startsWith('.d.');
  const primary =
    entry &&
    resolveCompilerEntry(
      entry,
      linkedDir,
      files,
      declaration ? { ...options, literalFirst: true, substituteDeclarations: true } : options,
    );
  if (primary && !/\.[cm]?jsx?$/.test(primary)) return primary;
  const index = exact
    ? null
    : resolveExtensionProbes(
        joinRepoPath(pkg.dir, 'index'),
        NODE_TS_EXTENSIONS,
        files,
        moduleSuffixes,
      );
  if (index && !/\.[cm]?jsx?$/.test(index)) return index;
  if (sibling) return sibling;
  if (pkg.nodeMain) {
    const main = resolveCompilerEntry(pkg.nodeMain, linkedDir, files, {
      typescript: false,
      moduleSuffixes,
      extensions: NODE_SCRIPT_EXTENSIONS,
    });
    if (main && /\.[cm]?jsx?$/.test(main)) return main;
  }
  return index;
}

/** A blocked target is terminal (null). Only a missing file (undefined)
 * permits trying an explicitly discovered source entry. */
function resolveExportStems(
  stems: readonly PackageStem[],
  declaresExports: boolean,
  allFiles: ReadonlySet<string>,
  conditions: PackageConditions,
  projectFiles?: FileResolutionOptions,
): string | null | undefined {
  const nativeSubpath = conditions.nativeScript && !declaresExports;
  // The compiler searches exports for a source or declaration first when
  // JavaScript is excluded. Private imports instead use the first match.
  const deferJs = declaresExports && conditions.typescript && !conditions.allowJs;
  let runtime: string | undefined;
  for (const stem of stems) {
    if (stem === null) return null;
    if (typeof stem !== 'string') return blockedVersionedLookup(conditions);
    const hit = resolveFile(stem, allFiles, {
      typescript: conditions.typescript,
      moduleSuffixes: conditions.moduleSuffixes,
      sourceFallback: !conditions.nativeScript && projectFiles?.sourceFallback,
      exact: declaresExports || (nativeSubpath && conditions.loader === 'import'),
      extensions: nativeSubpath ? NODE_REQUIRE_EXTENSIONS : undefined,
    });
    if (hit === null) continue;
    if (!deferJs || !/\.[cm]?jsx?$/.test(hit)) return hit;
    runtime ??= hit;
  }
  return runtime;
}

function activeCondition(key: string, conditions: PackageConditions): boolean {
  if (key === 'default' || key === conditions.loader) return true;
  if (key === 'node' && conditions.node) return true;
  if (!conditions.typescript) return key === 'node-addons' || key === 'module-sync';
  return key === 'types' || conditions.custom?.includes(key) === true;
}

function selectTargets(
  entries: readonly PackageTarget[],
  conditions: PackageConditions,
  stem?: string,
): PackageStem[] {
  if (entries.length === 1 && typeof entries[0] === 'string')
    return [plainFileTarget(entries[0], conditions, stem)];
  const selected: PackageStem[] = [];
  // A terminal branch stops its enclosing condition map. Node chooses a URL
  // before looking at the filesystem, while TypeScript can try later branches
  // when a declaration is missing.
  function terminal(entry: PackageTarget): boolean {
    if (entry === null) {
      // An explicit block ends the compiler's search before a JS-only retry.
      if (conditions.typescript) selected.push(null);
      return true;
    }
    if (typeof entry === 'string') {
      selected.push(plainFileTarget(entry, conditions, stem));
      return !conditions.typescript;
    }
    // A truncated branch may have selected a file. Unlike an invalid or null
    // target, it cannot be skipped to reach a later array alternative.
    if ('incomplete' in entry) {
      selected.push(entry);
      return true;
    }
    if ('package' in entry) {
      selected.push(
        stem === undefined ? entry : { package: substitutePackageStar(entry.package, stem) },
      );
      return !conditions.typescript;
    }
    // Invalid targets can be skipped by the compiler. Node may try a
    // later array item but never a later condition after selecting one.
    if ('invalid' in entry) return !conditions.typescript;
    if ('literal' in entry) {
      const target = selectedFileTarget(entry, conditions, stem);
      if (target !== undefined) selected.push(target);
      return !conditions.typescript;
    }
    if ('conditions' in entry) return selectConditions(entry.conditions);
    return selectAlternatives(entry.alternatives);
  }

  function selectConditions(branches: readonly [string, PackageTarget][]) {
    // Object.entries puts array indices first. Node rejects the whole map
    // before testing any condition, even inside a fallback array.
    const first = branches[0]?.[0];
    const index = Number(first);
    if (!conditions.typescript && isArrayElementIndex(index) && String(index) === first) {
      selected.push(null);
      return true;
    }
    return branches.some(([key, child]) => {
      if (activeCondition(key, conditions)) return terminal(child);
      if (!conditions.typescript || !key.startsWith('types@')) return false;
      // The index has no project compiler version. Keep earlier choices,
      // but stop before selecting a fallback that may be shadowed.
      selected.push(null);
      return true;
    });
  }

  function selectAlternatives(alternatives: readonly PackageTarget[]) {
    let blocked = !conditions.typescript && alternatives.length === 0;
    for (const child of alternatives) {
      if (!terminal(child)) continue;
      if (conditions.typescript || selected.length > 0) return true;
      blocked = true;
    }
    return blocked;
  }
  entries.some(terminal);
  return selected;
}

/**
 * Look a specifier up in a subpath map — `exports` or `imports`, which share
 * Node's matching rule exactly: an exact key wins, otherwise the pattern with
 * the longest literal prefix does, and its `*` takes whatever the specifier put
 * there.
 *
 * Shared because they diverged once: the `imports` side did an exact lookup
 * only, so a declared `"#internal/*"` could never match `#internal/foo`.
 */
export function matchSubpathMap(
  map: SubpathMap,
  specifier: string,
  conditions: PackageConditions,
): readonly PackageStem[] | null {
  const exact = map.get(specifier);
  if (exact !== undefined) return selectTargets(exact, conditions);

  let best: readonly PackageTarget[] | undefined;
  let prefix = -1;
  let suffix = 0;
  for (const [key, targets] of map) {
    const star = key.indexOf('*');
    if (star < 0 || star < prefix) continue;
    const tail = key.length - star - 1;
    if (star === prefix && tail <= suffix) continue;
    if (specifier.length <= star + tail) continue;
    if (!specifier.startsWith(key.slice(0, star)) || !specifier.endsWith(key.slice(star + 1)))
      continue;
    best = targets;
    prefix = star;
    suffix = tail;
  }
  if (!best) return null;
  const stem = specifier.slice(prefix, specifier.length - suffix);
  const selected = selectTargets(best, conditions, stem);
  // Bare package redirects delegate subpath validation to the target package.
  if (!conditions.typescript && typeof selected[0] === 'string' && invalidPackageSubpath(stem))
    return [null];
  return selected;
}

// Check the captured stem itself. Only ASCII escapes can spell a
// forbidden segment. Reserved separators and query text stay in the segment.
function invalidPackageSubpath(stem: string) {
  if (!stem.includes('%')) return invalidPackageSegment.test(stem);
  try {
    return invalidPackageSegment.test(decodeURI(stem));
  } catch {
    return invalidPackageSegment.test(stem.replaceAll(/%[0-7][\da-f]/gi, decodeURI));
  }
}

function substitutePackageStar(target: string, stem?: string) {
  if (stem === undefined) return target;
  return target.indexOf('*') === target.lastIndexOf('*')
    ? substituteStar(target, stem)
    : target.replaceAll('*', () => stem);
}

/**
 * Substitute a TypeScript `paths` target's single `*`. Node package
 * patterns can repeat the captured text in the target, handled above.
 */
export function substituteStar(target: string, stem: string): string {
  const star = target.indexOf('*');
  return star === -1 ? target : target.slice(0, star) + stem + target.slice(star + 1);
}

/** Candidate stems for one specifier into `pkg`, best first. */
function entryStemsFor(
  pkg: NodeWorkspacePackage,
  subpath: string,
  conditions: PackageConditions,
): readonly PackageStem[] {
  if (subpath === '') return selectTargets(pkg.entries.slice(0, 1), conditions);

  return matchSubpathMap(pkg.subpathExports, subpath, conditions) ?? [];
}

/** With no exports map, resolve against the package directory alone.
 * The importing project's regular file rules still apply. An ESM import
 * can substitute feature.ts for feature.js, but cannot append .ts. */
function resolveUnmappedSubpath(
  pkg: NodeWorkspacePackage,
  subpath: string,
  packages: NodeWorkspacePackages,
  files: ReadonlySet<string>,
  conditions: PackageConditions,
  projectFiles?: FileResolutionOptions,
) {
  const options = projectFiles ?? {
    typescript: true,
    moduleSuffixes: conditions.moduleSuffixes,
    extensions: NODE_TS_EXTENSIONS,
    exact: conditions.node && conditions.loader === 'import',
  };
  const dir = joinRepoPath(pkg.dir, subpath);
  const hit = resolveFile(dir, files, options);
  // File substitutions change the extension. Only an index lookup adds a separator.
  const sibling = hit && hit[dir.length] !== '/' ? hit : undefined;
  if (sibling && !/\.[cm]?jsx?$/.test(sibling)) return sibling;
  const entry = compilerSubdirectory(dir, packages);
  if (!entry && pkg.typesVersions) {
    const esm = packages.packageModules?.get(pkg.dir);
    const nested = resolveVersionedDirectory(
      pkg,
      dir,
      files,
      conditions,
      versionedOptions(conditions, true, esm),
    );
    if (nested) return nested;
    // A typed index and a sibling script both precede the mapped script index.
    if (!sibling && (!hit || /\.[cm]?jsx?$/.test(hit)))
      return (
        resolveVersionedDirectory(
          pkg,
          dir,
          files,
          conditions,
          versionedOptions(conditions, false, esm),
        ) ?? hit
      );
  }
  if (!entry && (!sibling || options.exact)) return hit;
  // A script must wait for the first pass to look for a typed directory entry.
  return resolveCompilerDirectory(entry ?? { dir }, files, options, sibling, pkg.dir);
}

function compilerSubdirectory(dir: string, packages: NodeWorkspacePackages) {
  let typings = packages.directoryTypings?.get(dir);
  let main = packages.directoryMains?.get(dir);
  const frontier = formatsBeyondScan.get(packages);
  if (frontier && !typings && main === undefined) {
    const entry = packageBeyondScan(dir, frontier, (_, candidate) => candidate === dir);
    typings = entry?.typings;
    main = entry?.main;
  }
  if (!typings && !main) return;
  return {
    dir,
    typings,
    nodeMain: main && path.posix.normalize(main),
  };
}

const directoryRequest = /(?:^|\/)\.{0,2}$/;

function resolveNativeSubpath(
  pkg: NodeWorkspacePackage,
  subpath: string,
  packages: NodeWorkspacePackages,
  files: ReadonlySet<string>,
  conditions: PackageConditions,
) {
  const relative = nativePackageSubpath(subpath, conditions.loader);
  if (relative === undefined) return null;
  if (!relative) return resolvePackageRootWithoutExports(pkg, packages, files, conditions, subpath);
  const path = joinRepoPath(pkg.dir, relative);
  if (conditions.loader === 'import') return files.has(path) ? path : null;
  return resolveNativeRequire(path, subpath, packages, files, pkg.dir);
}

/** LOAD_AS_FILE precedes LOAD_AS_DIRECTORY unless the request ends in a directory marker. */
export function resolveNativeRequire(
  dir: string,
  request: string,
  packages: NodeWorkspacePackages | null | undefined,
  files: ReadonlySet<string>,
  packageDir = '',
) {
  if (!directoryRequest.test(request)) {
    if (files.has(dir)) return dir;
    const file = resolveExtensionProbes(dir, NODE_REQUIRE_EXTENSIONS, files);
    if (file) return file;
  }
  const frontier = packages && formatsBeyondScan.get(packages);
  let nodeMain = packages?.directoryMains?.get(dir);
  if (nodeMain === undefined && frontier)
    nodeMain = packageBeyondScan(dir, frontier, (_, candidate) => candidate === dir)?.main;
  if (nodeMain === null) return null;
  return resolveNativePackageRoot({ dir, nodeMain }, files, packageDir, 'require');
}

// Start at the linked package boundary or at the relative importer's directory.
// The base is a filesystem path. Decode only the specifier and preserve empty
// URL segments until after "..": "dir//../x" selects dir/x via import and x via require.
export function nativePackageSubpath(
  subpath: string,
  loader: PackageConditions['loader'],
  fromFile?: string,
) {
  const esm = loader === 'import';
  const value = esm ? nodeUrlPath(subpath) : subpath;
  if (!value || (esm && directoryRequest.test(value))) return;
  if (fromFile && value.startsWith('/')) return value.slice(1);
  if (!fromFile && !value.includes('/') && value !== '.' && value !== '..') return value;
  const parts = fromFile?.split('/').slice(0, -1) ?? [];
  for (const part of value.split('/')) {
    if (part === '..') {
      if (!parts.length) return;
      parts.pop();
    } else if (part !== '.' && (esm || part)) parts.push(part);
  }
  return parts.filter(Boolean).join('/');
}

/**
 * The directories the workspace ADMITS as packages.
 *
 * `null` means the repository declares no workspace at all, in which case the
 * only package is the one at the root — a nested `package.json` somewhere in
 * `examples/` or `test/fixtures/` is not a member of anything and its name is
 * not addressable by an import.
 *
 * This gate is the difference between reading manifests and trusting them.
 * Without it, finding a `package.json` anywhere in the tree was enough to
 * register its name, which recreates the false-positive half of #2953 from a
 * different source: an app importing registry package `foo` would bind to an
 * excluded fixture that happens to declare `name: "foo"`. THIS repository is
 * the example — `test/fixtures/**` alone declares `@repo/utils` (added by this
 * very change) among others.
 */
interface WorkspaceScope {
  /** Positive patterns, repo-relative, as declared. */
  readonly include: readonly string[];
  /** `!`-prefixed patterns, with the `!` stripped. */
  readonly exclude: readonly string[];
  readonly includeRe: readonly RegExp[];
  readonly excludeRe: readonly RegExp[];
}

/** Whether `dir` (repo-relative, `''` for the root) is an admitted package. */
function admits(scope: WorkspaceScope | null, dir: string): boolean {
  // The root package is always itself, workspace or not.
  if (dir === '') return true;
  if (scope === null) return false;
  // An exclusion covers the directory AND everything under it: `!packages/legacy`
  // must keep `packages/legacy/foo` out even when a nested workspace root inside
  // the excluded subtree re-declares `packages/*`.
  if (scope.excludeRe.some((re) => matchesDirOrAncestor(re, dir))) return false;
  return scope.includeRe.some((re) => re.test(dir));
}

function matchesDirOrAncestor(re: RegExp, dir: string): boolean {
  let current = dir;
  while (current !== '') {
    if (re.test(current)) return true;
    const slash = current.lastIndexOf('/');
    current = slash === -1 ? '' : current.slice(0, slash);
  }
  return false;
}

/**
 * Match one workspace glob.
 *
 * The subset npm, pnpm, yarn and lerna actually use in `workspaces` /
 * `packages`: `*` within a segment, `**` across segments, `?`, and a leading
 * `!` for exclusion (handled by the caller). Other characters are literal.
 */
function globToRegExp(pattern: string): RegExp {
  const normalized = pattern.replace(/^\.\//, '').replace(/\/$/, '');
  let out = '';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        // `**/` may match nothing at all, so `packages/**/x` also matches
        // `packages/x`; a trailing `**` matches any depth below.
        if (normalized[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 2;
        } else {
          out += '.*';
          i += 1;
        }
      } else {
        out += '[^/]*';
      }
      continue;
    }
    if (ch === '?') {
      out += '[^/]';
      continue;
    }
    out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

/**
 * Read the repository's workspace declaration.
 *
 * All three spellings are read and merged, because a repo may carry more than
 * one (a pnpm workspace whose root `package.json` also lists `workspaces` for
 * tooling that does not read pnpm's file).
 */
async function loadWorkspaceScope(repoRoot: string): Promise<WorkspaceScope | null> {
  // Every workspace ROOT in the repo, not just the top level. keycloak keeps its
  // JavaScript workspace at `js/pnpm-workspace.yaml`; reading only the repo root
  // found no workspace, admitted no package, and `@keycloak/keycloak-ui-shared`
  // (780–845 raw calls per SHA) resolved 7 times. Patterns from a nested root
  // are rebased onto that root so `packages/*` under `js/` admits `js/packages/x`.
  //
  // Gated, though: a nested root counts only when the repo root declares NO
  // workspace (keycloak), or when the nested root's directory is itself admitted
  // by the root's scope. Unioning every nested root unconditionally let an
  // `examples/*/package.json` starter (turborepo/vite/nuxt templates carry
  // `workspaces`) admit its example packages — and, being shallow, outrank the
  // real package of the same name — and let a root inside an excluded subtree
  // re-admit what the outer `!exclusion` had removed.
  const [rootPatterns, workspaceRoots] = await Promise.all([
    readWorkspacePatternsAt(repoRoot),
    findWorkspaceRoots(repoRoot),
  ]);
  const rootScope = rootPatterns.length === 0 ? null : toScope(rootPatterns);
  const patterns: string[] = [...rootPatterns];
  const admitted: { root: string; prefix: string }[] = [];
  for (const root of workspaceRoots) {
    if (root === repoRoot) continue;
    const prefix = repoRelativeDir(repoRoot, root);
    if (rootScope !== null && !admits(rootScope, prefix)) continue;
    admitted.push({ root, prefix });
  }
  const nested = await Promise.all(
    admitted.map(async ({ root, prefix }) => {
      const rebase = (p: string): string => {
        const negated = p.startsWith('!');
        const body = negated ? p.slice(1) : p;
        const joined = prefix === '' ? body : `${prefix}/${body.replace(/^\.\//, '')}`;
        return negated ? `!${joined}` : joined;
      };
      return (await readWorkspacePatternsAt(root)).map(rebase);
    }),
  );
  for (const batch of nested) patterns.push(...batch);

  if (patterns.length === 0) return null;
  return toScope(patterns);
}

function toScope(patterns: readonly string[]): WorkspaceScope {
  const include = patterns.filter((p) => !p.startsWith('!'));
  const exclude = patterns.filter((p) => p.startsWith('!')).map((p) => p.slice(1));
  return {
    include,
    exclude,
    includeRe: include.map(globToRegExp),
    excludeRe: exclude.map(globToRegExp),
  };
}

/**
 * Files that declare a workspace besides `package.json` (read by
 * `readWorkspacePatternsAt`: pnpm in both spellings, lerna).
 */
export const WORKSPACE_DECLARATION_FILES = [
  'pnpm-workspace.yaml',
  'pnpm-workspace.yml',
  'lerna.json',
] as const;

/** The workspace patterns declared at ONE directory, all three spellings merged. */
async function readWorkspacePatternsAt(root: string): Promise<string[]> {
  const [rootManifest, yamlPkgs, ymlPkgs, lerna] = await Promise.all([
    readJsonFile(path.join(root, 'package.json')),
    readYamlPackages(path.join(root, 'pnpm-workspace.yaml')),
    readYamlPackages(path.join(root, 'pnpm-workspace.yml')),
    readJsonFile(path.join(root, 'lerna.json')),
  ]);
  const patterns: string[] = [];
  const workspaces = rootManifest?.workspaces;
  if (Array.isArray(workspaces)) {
    patterns.push(...workspaces.filter((w): w is string => typeof w === 'string'));
  } else if (workspaces !== null && typeof workspaces === 'object') {
    // Yarn's object form: `{ "packages": [...], "nohoist": [...] }`.
    const nested = (workspaces as { packages?: unknown }).packages;
    if (Array.isArray(nested)) {
      patterns.push(...nested.filter((w): w is string => typeof w === 'string'));
    }
  }
  patterns.push(...yamlPkgs, ...ymlPkgs);
  if (Array.isArray(lerna?.packages)) {
    patterns.push(...lerna.packages.filter((w): w is string => typeof w === 'string'));
  }
  return patterns;
}

/**
 * Directories that declare a workspace: the repo root plus any directory (to a
 * shallow depth — workspace roots sit near the top) holding a
 * `pnpm-workspace.yaml`, a `lerna.json`, or a `package.json` with `workspaces`.
 */
const WORKSPACE_ROOT_MAX_DEPTH = 4;
/**
 * Bound on the depth-≤4 directory walk. Generous on purpose: the previous 2,000
 * cap tripped silently in readdir order, so WHICH packages existed — and which
 * imports resolved — varied between two checkouts of the same commit. Tripping
 * it now warns, so a truncated scan is a logged fact rather than a quiet one.
 */
const WORKSPACE_ROOT_SCAN_MAX_DIRS = 50_000;
/**
 * Directory names whose nested `workspaces` are starters, fixtures, or test
 * trees — never members. A leftover `test/pnpm-workspace.yaml` must not become
 * a workspace root when the repo root declares none (the #2953 first-wins
 * class). A root `workspaces` glob that lists `test/*` still admits those
 * packages through the package.json walk; this set only stops nested-root
 * discovery from descending into those names.
 */
const NON_MEMBER_ROOT_DIRS = new Set([
  'example',
  'examples',
  'fixture',
  'fixtures',
  'template',
  'templates',
  'sample',
  'samples',
  'test',
  'tests',
  'e2e',
  '__tests__',
  'spec',
  'specs',
]);

/**
 * Vite's `DEFAULT_CONFIG_FILES` order. The first filename that exists is the
 * config Vite loads; leftover siblings are not a second live entry.
 */
export const VITE_CONFIG_FILES = [
  'vite.config.js',
  'vite.config.mjs',
  'vite.config.ts',
  'vite.config.cjs',
  'vite.config.mts',
  'vite.config.cts',
] as const;

function isMissingPath(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === 'ENOENT';
}

async function readDirSorted(dir: string): Promise<import('fs').Dirent[] | null> {
  try {
    return (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    );
  } catch (error) {
    // ENOENT permits outer lookup. An unreadable directory may hide a nearer package.
    return isMissingPath(error) ? [] : null;
  }
}

async function findWorkspaceRoots(repoRoot: string): Promise<string[]> {
  const roots: string[] = [repoRoot];
  const queue: { dir: string; depth: number }[] = [{ dir: repoRoot, depth: 0 }];
  let scanned = 0;
  while (scanned < queue.length) {
    if (scanned >= WORKSPACE_ROOT_SCAN_MAX_DIRS) {
      logger.warn(
        `[node] workspace-root scan of ${repoRoot} hit the ${WORKSPACE_ROOT_SCAN_MAX_DIRS}-directory cap; nested workspace roots below it were not considered`,
      );
      break;
    }
    const { dir, depth } = queue[scanned++]!;
    const entries = await readDirSorted(dir);
    if (entries === null) continue;
    if (dir !== repoRoot) {
      const names = new Set(entries.filter((e) => e.isFile()).map((e) => e.name));
      let declares = WORKSPACE_DECLARATION_FILES.some((name) => names.has(name));
      if (!declares && names.has('package.json')) {
        const manifest = await readJsonFile(path.join(dir, 'package.json'));
        declares = manifest?.workspaces !== undefined && manifest.workspaces !== null;
      }
      if (declares) roots.push(dir);
    }
    if (depth >= WORKSPACE_ROOT_MAX_DEPTH) continue;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (NON_MEMBER_ROOT_DIRS.has(entry.name.toLowerCase())) continue;
      const child = path.join(dir, entry.name);
      if (isHardcodedIgnoredDirectoryAtPath(repoRoot, child)) continue;
      queue.push({ dir: child, depth: depth + 1 });
    }
  }
  return roots;
}

// Node accepts one leading UTF-8 BOM, but a manifest must be a JSON object.
function parseManifestObject(source: string): Record<string, unknown> {
  const value = JSON.parse(source.startsWith('\uFEFF') ? source.slice(1) : source);
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new SyntaxError('Expected a JSON object');
  return value;
}

async function readJsonFile(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    return parseManifestObject(await fs.readFile(filePath, 'utf-8'));
  } catch {
    return null;
  }
}

/** A checkout can sit inside a package. A node_modules directory ends that package's scope. */
async function inheritsEsmPackage(repoRoot: string): Promise<boolean | undefined> {
  const directory = path.resolve(repoRoot);
  if (path.basename(directory) === 'node_modules') return undefined;
  const manifest = await readManifestAbove(directory);
  if (manifest === 'unreadable') return undefined;
  if (manifest !== 'absent') return declaredModuleFormat(manifest.type);
  const parent = path.dirname(directory);
  return parent === directory ? undefined : inheritsEsmPackage(parent);
}

/** A manifest above the checkout: the parsed object, `absent` (no file) or `unreadable` (anything else). */
async function readManifestAbove(
  directory: string,
): Promise<Record<string, unknown> | 'absent' | 'unreadable'> {
  try {
    return parseManifestObject(await fs.readFile(path.join(directory, 'package.json'), 'utf8'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable';
  }
}

/**
 * The Express declaration `require('express')` finds above the checkout, as a checkout inside a
 * package reads its module format: the nearest manifest above the root that declares `express`
 * decides. A node_modules directory or a manifest that cannot be read ends the walk.
 */
async function inheritedExpressFour(repoRoot: string): Promise<boolean | undefined> {
  let directory = path.resolve(repoRoot);
  for (;;) {
    const parent = path.dirname(directory);
    if (
      parent === directory ||
      path.basename(directory) === 'node_modules' ||
      path.basename(parent) === 'node_modules'
    )
      return undefined;
    directory = parent;
    const manifest = await readManifestAbove(directory);
    if (manifest === 'unreadable') return undefined;
    if (manifest === 'absent') continue;
    const declared = declaredExpressFour(manifest);
    if (declared !== undefined) return declared;
  }
}

/** What a checkout inside a package inherits from the manifests above it: its module format and its Express range. */
async function inheritRootFormats(
  repoRoot: string,
  packageModules: Map<string, boolean | undefined>,
  expressDirs: Map<string, boolean>,
): Promise<void> {
  if (!packageModules.has('')) {
    const format = await inheritsEsmPackage(repoRoot);
    if (format !== undefined) packageModules.set('', format);
  }
  if (expressDirs.has('')) return;
  const inherited = await inheritedExpressFour(repoRoot);
  if (inherited !== undefined) expressDirs.set('', inherited);
}

async function readYamlPackages(filePath: string): Promise<string[]> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf-8');
  } catch {
    return [];
  }
  try {
    const parsed = yaml.load(raw) as { packages?: unknown } | null;
    const packages = parsed?.packages;
    return Array.isArray(packages)
      ? packages.filter((p): p is string => typeof p === 'string')
      : [];
  } catch {
    return [];
  }
}

/**
 * Per-repo memo. The TS/JS/Vue scope resolvers and the unresolved-call ledger
 * classifier each ask for the same map during one analyze; without this the
 * 20k-directory walk ran once per asker (four times on a full run, one of them
 * inside the index lock). Invalidated at the start of every `runFullAnalysis`
 * so a long-lived server never serves a stale package map across runs.
 */
const workspacePackagesMemo = new Map<string, Promise<NodeWorkspacePackages | null>>();

export function invalidateNodeWorkspacePackages(repoRoot: string): void {
  workspacePackagesMemo.delete(path.resolve(repoRoot));
}

type PackageLoadOptions = { fresh?: boolean; filePaths?: readonly string[] };
export type WorkspacePackageOptions = PackageLoadOptions | { scanFiles: readonly string[] };

// Scan passes allocate one inventory for all providers. A later pass gets a new
// array even when its filenames match; rename refreshes never enter this cache.
const packagesByScan = new WeakMap<
  readonly string[],
  { root: string; pending: Promise<NodeWorkspacePackages | null> }
>();

export function loadNodeWorkspacePackages(
  repoRoot: string,
  options: WorkspacePackageOptions = {},
): Promise<NodeWorkspacePackages | null> {
  if (!('scanFiles' in options)) return loadWorkspacePackageSnapshot(repoRoot, options);
  const files = options.scanFiles;
  const root = path.resolve(repoRoot);
  const existing = packagesByScan.get(files);
  if (existing?.root === root) return existing.pending;
  const pending = loadWorkspacePackageSnapshot(root, { fresh: true, filePaths: files }).catch(
    (err: unknown) => {
      if (packagesByScan.get(files)?.pending === pending) packagesByScan.delete(files);
      throw err;
    },
  );
  packagesByScan.set(files, { root, pending });
  return pending;
}

function recordDeclaration(
  declarations: Map<string, boolean> | undefined,
  directory: string,
  declared: boolean | undefined,
) {
  if (declared !== undefined) declarations?.set(directory, declared);
}

function packageDirectories(files: readonly string[]) {
  const directories = new Set<string>();
  const manifests: string[] = [];
  for (const file of files) {
    // Vue scripts select the same conditional targets as standalone scripts.
    const language = getLanguageFromFilename(file);
    if (
      language === SupportedLanguages.JavaScript ||
      language === SupportedLanguages.TypeScript ||
      language === SupportedLanguages.Vue
    )
      directories.add(path.posix.dirname(file));
    else if (file.endsWith('/package.json')) manifests.push(path.posix.dirname(file));
  }
  return { directories, manifests };
}

// The bounded discovery scan can stop above a nearer installation. Check only
// ancestors already captured for indexed sources, without walking the subtree.
async function capturedInstallations(
  packages: ReadonlyMap<string, NodeWorkspacePackage>,
  capture: PackageFormatFrontier,
  opaque: Set<string>,
) {
  if (!packages.size || !capture.declarations.size) return packages;
  const owners = new Map<string, boolean>();
  for (const directory of capture.declarations.keys()) {
    const owner = path.join(capture.repoRoot, directory);
    const modules = path.join(owner, 'node_modules');
    try {
      const entry = lstatSync(modules, { throwIfNoEntry: false });
      if (entry?.isSymbolicLink()) owners.set(owner, true);
      else if (entry?.isDirectory() && realpathSync.native(modules) === modules)
        owners.set(owner, false);
    } catch {
      // The directory disappeared or is inaccessible, as in the normal scan.
    }
  }
  if (!owners.size) return packages;
  const byName = new Map(packages);
  await collectLinkFiles(
    capture.repoRoot,
    byName,
    new Map([...owners].sort(([a], [b]) => a.localeCompare(b))),
    opaque,
  );
  return byName;
}

async function loadWorkspacePackageSnapshot(
  repoRoot: string,
  options?: PackageLoadOptions,
): Promise<NodeWorkspacePackages | null> {
  // Rename capabilities must observe package changes without replacing the
  // indexing pass's shared memo or joining an older in-flight acquisition.
  const packages = options?.fresh
    ? await loadNodeWorkspacePackagesUncached(repoRoot)
    : await cachedWorkspacePackages(repoRoot);
  const frontier = packages && formatsBeyondScan.get(packages);
  if (!packages || !frontier || !options?.filePaths) return packages;

  // Freeze the formats governing the actual scan or rename inputs before parsing. Only a
  // standalone lookup without a source inventory needs the on-demand frontier afterwards.
  const capture = {
    ...frontier,
    declarations: new Map<string, UnscannedPackage | null>(),
    cacheLimit: Infinity,
  };
  const { directories, manifests } = packageDirectories(options.filePaths);
  for (const directory of directories) {
    // Visit every ancestor once. The nearest manifest and the one declaring
    // Express need not be the same, and directory mains apply at their own path.
    packageBeyondScan(directory, capture, () => false);
  }
  const opaqueInstallations = new Set(packages.opaqueInstallations);
  const byName = await capturedInstallations(packages.byName, capture, opaqueInstallations);
  // A directory with only package.json may point at a sibling via main,
  // but has no importer that could observe its own installation.
  for (const directory of manifests)
    if (!directories.has(directory)) packageBeyondScan(directory, capture, () => false);
  const packageModules = new Map(packages.packageModules);
  const packageImports = new Map(packages.packageImports);
  const directoryMains = new Map(packages.directoryMains);
  const directoryTypings = new Map(packages.directoryTypings);
  const expressDirs = new Map(packages.expressDirs);
  const compilerHosts = packages.compilerHosts && new Map(packages.compilerHosts);
  for (const [directory, declared] of capture.declarations) {
    if (declared === null) continue;
    packageModules.set(directory, declared.esm);
    recordDirectoryMain(directoryMains, directory, declared.main);
    recordDirectoryMain(directoryTypings, directory, declared.typings);
    if (declared.imports?.size) packageImports.set(directory, declared.imports);
    recordDeclaration(expressDirs, directory, declared.express);
    recordDeclaration(compilerHosts, directory, declared.compilerHost);
  }
  return {
    byName,
    ...(opaqueInstallations.size && { opaqueInstallations }),
    ...(compilerHosts && { compilerHosts }),
    packageModules,
    packageImports,
    directoryMains,
    directoryTypings,
    expressDirs,
  };
}

function cachedWorkspacePackages(repoRoot: string): Promise<NodeWorkspacePackages | null> {
  const key = path.resolve(repoRoot);
  const cached = workspacePackagesMemo.get(key);
  if (cached !== undefined) return cached;
  const pending: Promise<NodeWorkspacePackages | null> = loadNodeWorkspacePackagesUncached(
    repoRoot,
  ).catch((err: unknown) => {
    // Evict only OUR entry. If this load was invalidated while in flight and a
    // newer load has since been installed under the same key, deleting by key
    // alone would evict that one, and every later caller would start another
    // full scan instead of joining it.
    if (workspacePackagesMemo.get(key) === pending) workspacePackagesMemo.delete(key);
    throw err;
  });
  workspacePackagesMemo.set(key, pending);
  return pending;
}

type ScanDirectory = { dir: string; depth: number };

async function readWorkspaceDirectoryManifest(
  repoRoot: string,
  { dir, depth }: ScanDirectory,
  queue: ScanDirectory[],
  unscanned: Set<string>,
  installations: Map<string, boolean>,
) {
  // Same-depth name collisions resolve first-wins, so use a stable directory order.
  const entries = await readDirSorted(dir);
  if (!entries) return;
  let hasManifest = false;
  for (const entry of entries) {
    if (entry.name === 'package.json') hasManifest = entry.isFile();
    if (entry.name === 'node_modules' && (entry.isDirectory() || entry.isSymbolicLink())) {
      installations.set(dir, entry.isSymbolicLink());
      continue;
    }
    if (!entry.isDirectory()) continue;
    const childDir = path.join(dir, entry.name);
    if (isHardcodedIgnoredDirectoryAtPath(repoRoot, childDir)) continue;
    if (depth < SCAN_MAX_DEPTH) queue.push({ dir: childDir, depth: depth + 1 });
    else unscanned.add(repoRelativeDir(repoRoot, childDir));
  }
  if (!hasManifest) return;
  // A present but malformed package.json cannot inherit a parent's private imports.
  const manifest = await readJsonFile(path.join(dir, 'package.json'));
  return { dir, manifest };
}

function directoryMain(manifest: Record<string, unknown> | null, dir: string, nodeMain?: string) {
  if (!manifest) return null;
  const value = manifest.main;
  if (typeof value !== 'string' || !value) return;
  if (path.isAbsolute(value)) return null;
  const target = (nodeMain ?? path.posix.join(dir, value)).replace(/\/$/, '');
  if (target === '..' || target.startsWith('../')) return null;
  if (target === '.') return '';
  // Node probes the normalized directory, then appends an inferred suffix
  // to the original spelling. "./lib/." and "./lib/" have different URLs.
  return directoryRequest.test(value) ? joinRepoPath(dir, value) : target;
}

// Both scripts and declarations can provide directory entry points.
// Only native main lookup retains a malformed manifest's null marker.
function recordDirectoryMain<T extends string | null>(
  mains: Map<string, T>,
  directory: string,
  main: T | undefined,
) {
  if (main !== undefined) mains.set(directory, main);
}

// The next directory may be discovered by the preceding read. Yield one read at a time.
async function* workspaceManifests(
  repoRoot: string,
  unscanned: Set<string>,
  installations: Map<string, boolean>,
) {
  const queue: ScanDirectory[] = [{ dir: repoRoot, depth: 0 }];
  for (let i = 0; i < queue.length && i < SCAN_MAX_DIRS; i++)
    yield readWorkspaceDirectoryManifest(repoRoot, queue[i], queue, unscanned, installations);
  if (queue.length > SCAN_MAX_DIRS) {
    for (let i = SCAN_MAX_DIRS; i < queue.length; i++)
      unscanned.add(repoRelativeDir(repoRoot, queue[i].dir));
    logger.warn(
      `[node] package.json scan of ${repoRoot} hit the ${SCAN_MAX_DIRS}-directory cap; workspace packages below it will not resolve`,
    );
  }
}

/**
 * Collect the `package.json` of every ADMITTED workspace package.
 *
 * Directory-only BFS: the sole files opened are manifests and the workspace
 * declaration, so this is far cheaper than the C# namespace scan next door,
 * which reads every `.cs` file.
 */
async function loadNodeWorkspacePackagesUncached(
  repoRoot: string,
): Promise<NodeWorkspacePackages | null> {
  const scope = await loadWorkspaceScope(repoRoot);
  const byName = new Map<string, NodeWorkspacePackage>();
  const packageModules = new Map<string, boolean | undefined>();
  const packageImports = new Map<string, SubpathMap>();
  const expressDirs = new Map<string, boolean>();
  const unscanned = new Set<string>();
  const compilerHosts = new Map<string, boolean>();
  let hasVersions = false;
  const directoryMains = new Map<string, string | null>();
  const directoryTypings = new Map<string, string>();
  const installations = new Map<string, boolean>();
  for await (const entry of workspaceManifests(repoRoot, unscanned, installations)) {
    if (!entry) continue;
    const { dir } = entry;
    const manifest = entry.manifest ?? {};
    const relDir = repoRelativeDir(repoRoot, dir);
    packageModules.set(relDir, declaredModuleFormat(manifest.type));
    const imports = collectImports(manifest.imports, relDir);
    if (imports?.size) packageImports.set(relDir, imports);
    recordDeclaration(expressDirs, relDir, declaredExpressFour(manifest));
    recordDeclaration(compilerHosts, relDir, declaredCompilerHost(manifest));
    const declarations = declaredTypings(manifest, relDir);
    recordDirectoryMain(directoryTypings, relDir, declarations.typings);
    // Directory entries are usable through a package subpath, even outside
    // the declared workspace. Only admitted packages are visible by name.
    const pkg = admits(scope, relDir)
      ? await readManifest(manifest, repoRoot, dir, relDir, imports, declarations)
      : null;
    recordDirectoryMain(
      directoryMains,
      relDir,
      directoryMain(entry.manifest, relDir, pkg?.package.nodeMain),
    );
    // BFS visits shallower directories first, so a top-level package outranks a nested duplicate.
    if (pkg !== null && !byName.has(pkg.name)) {
      byName.set(pkg.name, pkg.package);
      hasVersions ||= pkg.package.typesVersions !== undefined;
    }
  }

  const opaqueInstallations = new Set<string>();
  await collectLinkFiles(repoRoot, byName, installations, opaqueInstallations);
  await inheritRootFormats(repoRoot, packageModules, expressDirs);
  const packages = {
    byName,
    ...(opaqueInstallations.size && { opaqueInstallations }),
    ...(hasVersions && { compilerHosts }),
    packageModules,
    packageImports,
    directoryMains,
    directoryTypings,
    expressDirs,
  };
  if (unscanned.size > 0) {
    formatsBeyondScan.set(packages, {
      repoRoot: await fs.realpath(repoRoot),
      roots: unscanned,
      declarations: new Map(),
      // A standalone caller supplies one file at a time and can retain this loader indefinitely.
      cacheLimit: 4096,
    });
    return packages;
  }
  if (
    hasVersions ||
    opaqueInstallations.size ||
    packageImports.size ||
    directoryMains.size ||
    directoryTypings.size
  )
    return packages;
  return completeWorkspacePackages(byName, packageModules, expressDirs);
}

function completeWorkspacePackages(
  byName: Map<string, NodeWorkspacePackage>,
  packageModules: Map<string, boolean | undefined>,
  expressDirs: Map<string, boolean>,
): NodeWorkspacePackages | null {
  if (expressDirs.size) return { byName, packageModules, expressDirs };
  // A nearer unnamed manifest also ends the parent package's self-name scope.
  if ([...byName.values()].some((pkg) => pkg.declaresExports)) return { byName, packageModules };
  if ([...packageModules.values()].some((format) => format !== undefined))
    return { byName, packageModules };
  return byName.size === 0 ? null : { byName };
}

function declaredTypings(parsed: Record<string, unknown>, dir: string) {
  for (const field of ['typings', 'types']) {
    const value = parsed[field];
    if (typeof value === 'string' && value !== '') {
      if (path.isAbsolute(value)) return { typings: value };
      return { typings: path.posix.join(dir, value) };
    }
  }
  return {};
}

// Inspect directory entries in node_modules and declared scopes only.
// Never descend into packages or read the contents of excluded files.
async function collectLinkFiles(
  root: string,
  packages: Map<string, NodeWorkspacePackage>,
  installations: ReadonlyMap<string, boolean>,
  opaque: Set<string>,
) {
  if (!packages.size || !installations.size) return;
  const scopes = new Set<string>();
  for (const name of packages.keys()) if (name.startsWith('@')) scopes.add(name.split('/')[0]);
  const links = new Map<string, Map<string, InstalledEntry>>();
  const scan: LinkScan = { root, packages, installations, scopes, opaque, directories: new Map() };
  for (const [owner, linked] of installations)
    await queueInstallation(scan, path.join(owner, 'node_modules'), '', [owner], linked);
  // All installation parents precede the scopes that they enqueue. Each
  // physical directory has all of its importing owners before its one read.
  for (const [dir, { scope, owners }] of scan.directories) {
    const importers = owners.map((owner) => repoRelativeDir(root, owner));
    const record = (name: string, entry: InstalledEntry) => {
      // A nearer ordinary link can hide an outer installation's file.
      const group = links.get(name) ?? new Map(packages.get(name)?.installations);
      for (const importer of importers) group.set(importer, entry);
      links.set(name, group);
    };
    await collectLinkDirectory(scan, dir, scope, owners, record);
  }
  for (const [name, entries] of links) {
    let pkg = packages.get(name);
    if (!pkg) continue;
    if (!pkg.dir && entries.get('')?.workspace === true) {
      pkg = { ...pkg, linkedRoot: true };
      packages.set(name, pkg);
    }
    // Keep closer links if an unverified parent could otherwise hide them.
    if ((pkg.dir || pkg.linkedRoot) && hasOnlyWorkspaceLinks(name, entries, opaque)) continue;
    packages.set(name, { ...pkg, installations: entries });
  }
}

function hasOnlyWorkspaceLinks(
  name: string,
  entries: ReadonlyMap<string, InstalledEntry>,
  opaque: ReadonlySet<string>,
) {
  for (const [dir, entry] of entries) {
    if (entry.workspace !== true || entry.files.size) return false;
    if (opaque.size && installationBoundary(name, dir, opaque) !== undefined) return false;
  }
  return true;
}

interface LinkScan {
  readonly directories: Map<string, { scope: string; owners: string[] }>;
  readonly root: string;
  readonly packages: Map<string, NodeWorkspacePackage>;
  readonly installations: ReadonlyMap<string, boolean>;
  readonly scopes: ReadonlySet<string>;
  readonly opaque: Set<string>;
}

// Only a collapsed parent can hide a path through another link.
function preservesParentSegments(target: string) {
  return !target.includes('..') || path.normalize(target) === target;
}

// Follow an alias only to a known, ordinary installation in this scan.
// Both lookup orders must agree before inspecting its directory entries.
async function verifiedInstallation(scan: LinkScan, dir: string, scope: string) {
  const raw = await linkTarget(dir);
  if (!raw) return;
  const direct = path.resolve(path.dirname(dir), raw);
  const modules = scope ? path.dirname(direct) : direct;
  if (scope && path.basename(direct) + '/' !== scope) return;
  if (
    path.basename(modules) !== 'node_modules' ||
    scan.installations.get(path.dirname(modules)) !== false
  )
    return;
  // The parent directory is already known. Its scope may itself be a link.
  if (!scope && preservesParentSegments(raw)) return direct;
  const target = await fs.realpath(dir).catch(() => undefined);
  return target === direct ? target : undefined;
}

function markOpaqueInstallation(scan: LinkScan, scope: string, owners: readonly string[]) {
  for (const owner of owners)
    scan.opaque.add(repoRelativeDir(scan.root, path.join(owner, 'node_modules', scope)));
}

async function queueInstallation(
  scan: LinkScan,
  dir: string,
  scope: string,
  owners: readonly string[],
  linked: boolean,
) {
  const target = linked ? await verifiedInstallation(scan, dir, scope) : dir;
  if (!target) return markOpaqueInstallation(scan, scope, owners);
  const queued = scan.directories.get(target);
  if (!queued) {
    scan.directories.set(target, { scope, owners: [...owners] });
    return;
  }
  for (const owner of owners) queued.owners.push(owner);
}

async function collectLinkDirectory(
  scan: LinkScan,
  dir: string,
  scope: string,
  owners: readonly string[],
  record: (name: string, entry: InstalledEntry) => void,
) {
  const { root, packages, scopes } = scan;
  const entries = await readDirSorted(dir);
  if (entries === null) return markOpaqueInstallation(scan, scope, owners);
  const links = new Map<string, WorkspaceLink>();
  const files = new Map<string, Map<string, InstalledFile>>();
  for (const item of entries) {
    const symbolic = item.isSymbolicLink();
    if (!scope && scopes.has(item.name) && (item.isDirectory() || symbolic))
      await queueInstallation(scan, path.join(dir, item.name), item.name + '/', owners, symbolic);
    const name = scope + item.name;
    const pkg = packages.get(name);
    if (pkg)
      links.set(name, await workspaceLink(root, pkg.dir, symbolic && path.join(dir, item.name)));
    if (item.isFile() || symbolic)
      await linkFiles(scan, dir, scope, files, item, symbolic && links.get(name) === false);
  }
  for (const [name, workspace] of links)
    record(name, { workspace, files: files.get(name) ?? new Map() });
  for (const [name, peers] of files) if (!links.has(name)) record(name, { files: peers });
}

async function linkFiles(
  scan: LinkScan,
  dir: string,
  scope: string,
  files: Map<string, Map<string, InstalledFile>>,
  item: import('node:fs').Dirent,
  exact: boolean,
) {
  const { root, packages } = scan;
  const name = scope + item.name;
  const extension = /\.(?:[jt]sx?|json|node)$/.exec(name);
  if (!extension && !exact) return;
  // An exact file can also be a sibling of another package. Resolve its
  // link only once, including when it points at an unindexed file.
  const matches = exact ? [name] : [];
  // moduleSuffixes can contain punctuation and need not begin with a dot.
  for (let i = extension?.index ?? 0; i > scope.length; i--) {
    const pkg = name.slice(0, i);
    if (packages.has(pkg)) matches.push(pkg);
  }
  if (!matches.length) return;
  const target = item.isSymbolicLink() ? await linkedSource(root, dir, item.name) : null;
  if (target === undefined) return;
  for (const pkg of matches) {
    const peers = files.get(pkg) ?? new Map<string, InstalledFile>();
    peers.set(name.slice(pkg.length), target);
    files.set(pkg, peers);
  }
}

function linkTarget(link: string) {
  return fs.readlink(link).catch(() => undefined);
}

function workspaceFile(root: string, target: string) {
  const relative = repoRelativeDir(root, target);
  if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) return null;
  return relative;
}

// nodejs/node#65457 changed when Node follows parent components. Probe
// only for indirect links. A module file cannot have a child: older hosts
// collapse the parent first, whereas physical lookup fails with ENOTDIR.
function nativeLinkOrder() {
  try {
    realpathSync(import.meta.filename + '/child/..');
    return 'lexical';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOTDIR' ? 'physical' : 'unknown';
  }
}
let linkOrder: ReturnType<typeof nativeLinkOrder> | undefined;
function nativeLinkTarget(root: string, direct: string, source: string) {
  linkOrder ??= nativeLinkOrder();
  if (linkOrder === 'physical') return source;
  return linkOrder === 'lexical' ? runtimeLink(root, direct) : null;
}

// A physical path can exist while its normalized spelling loops. Keep the exceptional
// walk bounded and inspect only link metadata inside the repository.
async function runtimeLink(root: string, target: string, remaining = 40): Promise<string | null> {
  const relative = workspaceFile(root, target);
  if (relative === null || !remaining) return null;
  let current = root;
  const parts = relative.split('/');
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = await fs.lstat(current).catch(() => undefined);
    if (!stat) return null;
    if (!stat.isSymbolicLink()) continue;
    // Node verifies each link before normalizing its text. Otherwise a
    // missing segment followed by ".." could select a same-named decoy.
    if (!(await fs.stat(current).catch(() => undefined))) return null;
    const raw = await linkTarget(current);
    if (!raw) return null;
    const next = path.resolve(path.dirname(current), raw, parts.slice(index + 1).join(path.sep));
    return next === target ? null : runtimeLink(root, next, remaining - 1);
  }
  return relative;
}

async function workspaceLink(
  root: string,
  dir: string,
  link: string | false,
): Promise<WorkspaceLink> {
  if (!link) return false;
  const raw = await linkTarget(link);
  if (!raw) return false;
  const direct = path.resolve(path.dirname(link), raw);
  const owner = path.resolve(root, dir);
  // Direct workspace links have known parents. A collapsed parent segment
  // can instead pass through an alias before reaching a different manifest.
  if (direct === owner && preservesParentSegments(raw)) return true;
  if (workspaceFile(root, direct) === null) return false;
  const physical = await fs.realpath(link).catch(() => undefined);
  if (physical !== owner) return false;
  return (await nativeLinkTarget(root, direct, dir)) === dir ? true : 'compiler';
}

async function linkedSource(root: string, dir: string, name: string) {
  const link = path.join(dir, name);
  const raw = await linkTarget(link);
  const direct = raw && path.resolve(dir, raw);
  if (!direct || !workspaceFile(root, direct)) return null;
  const target = await fs
    .realpath(link)
    .catch((error: NodeJS.ErrnoException) =>
      error.code === 'ENOENT' || error.code === 'ENOTDIR' ? undefined : null,
    );
  if (!target) return target;
  const source = workspaceFile(root, target);
  if (!source) return null;
  const stat = await fs.lstat(target).catch(() => null);
  if (!stat) return null;
  if (!stat.isFile()) return;
  const runtime = target !== direct ? await nativeLinkTarget(root, direct, source) : source;
  return { source, runtime };
}

async function readManifest(
  parsed: Record<string, unknown>,
  repoRoot: string,
  dir: string,
  packageDir: string,
  imports: SubpathMap | undefined,
  typings: Pick<NodeWorkspacePackage, 'typings'>,
): Promise<{ name: string; package: NodeWorkspacePackage } | null> {
  const name = typeof parsed.name === 'string' ? parsed.name : '';
  if (name === '') return null;

  const rebase = (raw: string): string => joinRepoPath(packageDir, stripEntryPrefixes(raw));

  const subpathExports = new Map<string, readonly PackageTarget[]>();
  const rootExports = collectExports(parsed.exports, subpathExports, packageDir);

  // `exports`, when present, is the package's ENTIRE public interface: Node
  // ignores `main` outright and refuses any subpath the map does not list. This
  // resolver already honoured that restriction for subpaths (`entryStemsFor`)
  // and not for the ROOT, which is the same rule — so a manifest exporting only
  // `"./feature"` still answered a bare `@repo/pkg` with `src/index`, an edge
  // for an import that does not resolve in the real project.
  const declaresExports = parsed.exports !== undefined && parsed.exports !== null;
  const entries: string[] = [];
  if (!declaresExports) {
    for (const field of ['module', 'main', 'types', 'typings']) {
      const value = parsed[field];
      if (typeof value === 'string') push(entries, rebase(value));
    }
  }
  // Entry points that name BUILD OUTPUT (`main: dist/x.js`, `exports: ./dist/…`)
  // never match an indexed source file — the package's real source entry has to
  // be discovered. keycloak's `@keycloak/keycloak-ui-shared` publishes
  // `dist/keycloak-ui-shared.js` and keeps its entry in `vite.config.ts`
  // (`build.lib.entry: 'src/main.ts'`); with only the declared fields it had 7
  // resolved calls against ~845 raw. Tried in a fixed order, and ONLY appended
  // (declared entries keep precedence): `source` / `publishConfig.source`, the
  // vite `lib.entry`, then `src/main` / `src/index`. More than one candidate
  // that exists on disk is recorded as ambiguous rather than picked — a wrong
  // entry binds every import of the package to the wrong file.
  // A package whose `exports` map has no `"."` (only subpaths) refuses the bare
  // specifier outright; discovery must not manufacture a `src/index` root for it.
  const rootlessExports = declaresExports && rootExports.length === 0;
  const discovered = rootlessExports
    ? { entries: [], ambiguous: [], allowConventional: false }
    : await discoverSourceEntries(parsed, dir, repoRoot);
  for (const entry of discovered.entries) push(entries, entry);
  if (!declaresExports && discovered.allowConventional) {
    for (const conventional of ['src/index', 'index', 'lib/index']) {
      push(entries, joinRepoPath(packageDir, conventional));
    }
  }
  if (discovered.ambiguous.length > 0) {
    logger.warn(
      `[node] package ${name}: ${discovered.ambiguous.length} candidate source entries (${discovered.ambiguous.join(', ')}) — none adopted; declare \`source\` or a single lib entry`,
    );
  }

  return {
    name,
    package: {
      dir: packageDir,
      entries: [...rootExports, ...entries],
      ...typings,
      ...versionedTypes(parsed.typesVersions),
      ...(typeof parsed.main === 'string' &&
        parsed.main !== '' && {
          nodeMain: path.posix.join(packageDir, parsed.main),
        }),
      ...(declaresExports && { declaresExports: true }),
      subpathExports,
      subpathImports: imports ?? new Map(),
    },
  };
}

/**
 * The top level of `exports` is either a subpath map or shorthand for ".".
 */
function collectExports(
  node: unknown,
  subpaths: Map<string, readonly PackageTarget[]>,
  dir: string,
): PackageTarget[] {
  if (node == null) return [];
  if (typeof node !== 'object' || Array.isArray(node)) return [packageTarget(node, dir)];
  const fields = Object.entries(node);
  if (!fields.some(([key]) => key.startsWith('.'))) return [packageTarget(node, dir)];
  // Node rejects the entire package map before selecting a subpath.
  if (fields.some(([key]) => !key.startsWith('.'))) return [];
  let root: PackageTarget[] = [];
  for (const [key, value] of fields) {
    if (key === '.') root = [packageTarget(value, dir)];
    else if (key.startsWith('./')) subpaths.set(key.slice(2), [packageTarget(value, dir)]);
  }
  return root;
}

function collectImports(node: unknown, dir: string): SubpathMap | undefined {
  if (!node || typeof node !== 'object') return;
  const imports = new Map<string, readonly PackageTarget[]>();
  for (const [key, value] of Object.entries(node)) {
    if (key.startsWith('#')) imports.set(key, [packageTarget(value, dir, true)]);
  }
  return imports;
}

const encodedSeparator = /%(?:2f|5c)/i;
const urlSyntax = /[?#%\t\r\n\\]/;
const invalidPackageSegment = /(?:^|\/)(?:\.{1,2}|node_modules)(?:\/|$)/i;

function urlPathname(value: string) {
  const suffix = value.search(/[?#]/);
  return suffix === -1 ? value : value.slice(0, suffix);
}

/** Node decodes a file URL once. TypeScript normalizes separators without URL decoding. */
export function nodeUrlPath(value: string): string | null {
  // A relative URL follows a non-empty base. Strip trailing C0 and space
  // before the query split. Percent-encoded whitespace is part of the path.
  let end = value.length;
  while (end && value.codePointAt(end - 1) <= 32) end--;
  const trimmed = value.slice(0, end);
  if (!urlSyntax.test(trimmed)) return trimmed;
  // A file URL treats a literal backslash as a separator. Encoded separators remain invalid.
  const path = urlPathname(trimmed.replaceAll(/[\t\r\n]/g, '')).replaceAll('\\', '/');
  if (!path.includes('%')) return path;
  if (encodedSeparator.test(path)) return null;
  try {
    return decodeURIComponent(path);
  } catch {
    return null;
  }
}

// Expanding before URL parsing matters for escaped stars, URL syntax and
// trailing C0 or space that a suffix would preserve.
function plainPackageStem(stem: string) {
  return stem.codePointAt(stem.length - 1) > 32 && !urlSyntax.test(stem);
}

function canExpandDecodedPattern(entry: PackageFileTarget, stem: string) {
  return plainPackageStem(stem) && (entry.urlPath === entry.literal || !/%2a/i.test(entry.literal));
}

function plainFileTarget(entry: string, conditions: PackageConditions, stem?: string) {
  if (stem === undefined || !entry.includes('*')) return entry;
  const target = substitutePackageStar(entry, stem);
  if (plainPackageStem(stem)) return target;
  if (conditions.typescript) return target.replaceAll('\\', '/');
  if (conditions.loader === 'require' && encodedSeparator.test(target)) return null;
  return nodeUrlPath(target);
}

// An invalid target lets Node try another array entry. URL decoding happens
// after selection, so a malformed URL blocks the remaining alternatives.
function selectedFileTarget(
  entry: PackageFileTarget,
  conditions: PackageConditions,
  stem?: string,
) {
  let dir = entry.dir ?? '';
  let literal = entry.literal;
  if (conditions.typescript)
    return joinRepoPath(dir, substitutePackageStar(literal, stem).replaceAll('\\', '/'));
  let path = entry.urlPath;
  if (path === undefined) return undefined;
  if (stem !== undefined) {
    // Node expands '*' in the entire resolved URL, including its directory.
    if (dir.includes('*')) {
      literal = joinRepoPath(dir.split('/').map(encodeURIComponent).join('/'), literal);
      dir = '';
      path = null;
    }
    if (path !== null && canExpandDecodedPattern(entry, stem)) {
      path = substitutePackageStar(path, stem);
    } else {
      literal = substitutePackageStar(literal, stem);
      path = nodeUrlPath(literal);
    }
  }
  if (conditions.loader === 'require' && encodedSeparator.test(literal)) return null;
  return path === null ? null : joinRepoPath(dir, path);
}

function packageFileTarget(relative: string, dir: string): PackageTarget {
  const path = nodeUrlPath(relative);
  const raw = path === relative ? relative : urlPathname(relative);
  if (invalidPackageSegment.test(raw)) return { invalid: true };
  // Preserve the plain path for ordinary targets, including patterns. An
  // escaped package directory needs to stay separate during URL expansion.
  if (path === relative && !dir.includes('*') && (!relative.includes('*') || !urlSyntax.test(dir)))
    return joinRepoPath(dir, relative);
  const urlPath = path !== null && invalidPackageSegment.test(path) ? undefined : path;
  return { dir, literal: relative, urlPath };
}

// Bound both construction and later traversal of nested conditions and arrays.
const PACKAGE_TARGET_MAX_DEPTH = 128;

/** Record the manifest once. Loader choice belongs to the importing site.
 * Retain emitted extensions, since foo.mjs and foo.cjs have distinct sources. */
function packageTarget(node: unknown, dir: string, imports = false, depth = 0): PackageTarget {
  if (depth >= PACKAGE_TARGET_MAX_DEPTH) return { incomplete: true };
  if (Array.isArray(node))
    return { alternatives: node.map((item) => packageTarget(item, dir, imports, depth + 1)) };
  if (node !== null && typeof node === 'object') {
    return {
      conditions: Object.entries(node).map(([key, value]) => [
        key,
        packageTarget(value, dir, imports, depth + 1),
      ]),
    };
  }
  if (node === null) return null;
  if (typeof node !== 'string') return { invalid: true };
  if (node.startsWith('./')) return packageFileTarget(node.slice(2), dir);
  if (!imports || node.startsWith('../') || node.startsWith('/') || node.includes(':'))
    return { invalid: true };
  return { package: node };
}

/**
 * Does a declared entry point at build output rather than source? Output
 * directories and minified bundles. A plain `.js` is NOT build output on its
 * own — `main: "src/index.js"` / `index.js` is a JavaScript package's source,
 * and treating every `.js` as output ran discovery for essentially every CJS
 * package and could adopt a `src/main` beside the real entry.
 */
function looksLikeBuildOutput(entry: string): boolean {
  return /(^|\/)(dist|build|lib|out|esm|cjs|umd)\//.test(entry) || /\.min\.[cm]?js$/.test(entry);
}

function declaredRootExportStrings(exportsRoot: unknown): string[] {
  if (typeof exportsRoot === 'string') return [exportsRoot];
  if (exportsRoot === null || typeof exportsRoot !== 'object') return [];
  const dot = (exportsRoot as Record<string, unknown>)['.'];
  if (typeof dot === 'string') return [dot];
  if (dot === null || typeof dot !== 'object') return [];
  return Object.values(dot).filter((v): v is string => typeof v === 'string');
}

async function existingStems(repoRoot: string, stems: readonly string[]): Promise<string[]> {
  const present = await Promise.all(stems.map((stem) => stemExists(repoRoot, stem)));
  const existing: string[] = [];
  for (let i = 0; i < stems.length; i++) {
    if (present[i]) push(existing, stems[i]!);
  }
  return existing;
}

async function discoverSourceEntries(
  parsed: Record<string, unknown>,
  dir: string,
  repoRoot: string,
): Promise<{ entries: string[]; ambiguous: string[]; allowConventional: boolean }> {
  const packageDir = repoRelativeDir(repoRoot, dir);
  const rebase = (raw: string): string => joinRepoPath(packageDir, stripEntryPrefixes(raw));
  const declared: string[] = declaredRootExportStrings(parsed.exports);
  for (const field of ['module', 'main']) {
    const value = parsed[field];
    if (typeof value === 'string') declared.push(value);
  }
  // Only when every declared entry is build output (or nothing is declared and
  // the conventional stems are absent) does discovery run at all.
  if (declared.length > 0 && !declared.every(looksLikeBuildOutput))
    return { entries: [], ambiguous: [], allowConventional: true };

  const candidates: string[] = [];
  const source = parsed.source;
  if (typeof source === 'string') candidates.push(rebase(source));
  const publishConfig = parsed.publishConfig;
  if (publishConfig !== null && typeof publishConfig === 'object') {
    const ps = (publishConfig as Record<string, unknown>).source;
    if (typeof ps === 'string') candidates.push(rebase(ps));
  }
  let hasViteConfig = false;
  for (const cfg of VITE_CONFIG_FILES) {
    let text: string;
    try {
      text = await fs.readFile(path.join(dir, cfg), 'utf-8');
    } catch (err) {
      if (isMissingPath(err)) continue;
      // Present but unreadable: Vite still selected this filename.
      hasViteConfig = true;
      break;
    }
    hasViteConfig = true;
    try {
      const entry = await staticViteEntry(text);
      if (entry !== null) push(candidates, rebase(entry));
    } catch {
      // Parse/load failure is not a missing file — do not fall through to a leftover sibling.
    }
    break;
  }
  let existing = await existingStems(repoRoot, candidates);
  // A config we cannot establish is not evidence for a conventional entry.
  if (existing.length === 0 && !hasViteConfig) {
    existing = await existingStems(
      repoRoot,
      ['src/main', 'src/index'].map((conventional) => joinRepoPath(packageDir, conventional)),
    );
  }
  const allowConventional = !hasViteConfig && candidates.length === 0;
  if (existing.length > 1) return { entries: [], ambiguous: existing, allowConventional };
  return { entries: existing, ambiguous: [], allowConventional };
}

/** Read a literal exported build.lib.entry without evaluating repository code. */
async function staticViteEntry(text: string): Promise<string | null> {
  // Most manifests need no Vite discovery. Keep native grammars off that path.
  const [{ default: TreeSitter }, { default: grammar }, { parseSourceSafe }] = await Promise.all([
    import('tree-sitter'),
    import('tree-sitter-typescript'),
    import('../../../tree-sitter/safe-parse.js'),
  ]);
  const parser = new TreeSitter();
  parser.setLanguage(grammar.typescript);
  const tree = parseSourceSafe(parser, text);
  if (tree.rootNode.hasError) return null;
  const exports = tree.rootNode.namedChildren.filter(
    (node) => node.type === 'export_statement' && node.children.some((c) => c.type === 'default'),
  );
  if (exports.length !== 1) return null;
  let config = unwrapViteDefineConfig(tree, exports[0]!.childForFieldName('value'));
  if (config === null) return null;
  for (const key of ['build', 'lib', 'entry']) config = staticObjectProperty(config, key);
  return staticStringValue(config);
}

/** Unwrap `defineConfig({...})` from Vite; refuse local or re-exported helpers. */
function unwrapViteDefineConfig(
  tree: { rootNode: Parser.SyntaxNode },
  config: Parser.SyntaxNode | null,
): Parser.SyntaxNode | null {
  if (config?.type !== 'call_expression') return config;
  if (config.childForFieldName('function')?.text !== 'defineConfig') return null;
  // A locally defined helper need not preserve its argument like Vite does.
  if (
    tree.rootNode
      .descendantsOfType(['function_declaration', 'variable_declarator'])
      .some((node) => node.childForFieldName('name')?.text === 'defineConfig')
  )
    return null;
  for (const statement of tree.rootNode.namedChildren) {
    if (statement.type !== 'import_statement') continue;
    if (!statement.descendantsOfType('identifier').some((n) => n.text === 'defineConfig')) continue;
    if (staticStringValue(statement.childForFieldName('source')) !== 'vite') return null;
    const identityImport = statement.descendantsOfType('import_specifier').some((specifier) => {
      const imported = specifier.childForFieldName('name')?.text;
      const local = specifier.childForFieldName('alias')?.text ?? imported;
      return imported === 'defineConfig' && local === 'defineConfig';
    });
    if (!identityImport) return null;
  }
  const args = config
    .childForFieldName('arguments')
    ?.namedChildren.filter((n) => n.type !== 'comment');
  if (args?.length !== 1) return null;
  return args[0]!;
}

function staticStringValue(node: Parser.SyntaxNode | null): string | null {
  if (node?.type !== 'string' || node.namedChildren.some((n) => n.type === 'escape_sequence'))
    return null;
  return node.text.slice(1, -1);
}

/** Reject computed keys, spreads and duplicate properties that could override a value. */
function staticObjectProperty(
  node: Parser.SyntaxNode | null,
  key: string,
): Parser.SyntaxNode | null {
  if (node?.type !== 'object') return null;
  let value: Parser.SyntaxNode | null = null;
  for (const member of node.namedChildren) {
    if (member.type === 'comment') continue;
    if (member.type !== 'pair') return null;
    const name = member.childForFieldName('key');
    if (name?.type !== 'property_identifier' && name?.type !== 'string') return null;
    if (name.type === 'string') {
      const property = staticStringValue(name);
      if (property === null) return null;
      if (property !== key) continue;
    } else if (name.text !== key) {
      continue;
    }
    if (value !== null) return null;
    value = member.childForFieldName('value');
  }
  return value;
}

/** A repo-relative stem exists as a source file (with any TS/JS extension). */
// The root is threaded explicitly: a module-level "current root" clobbered
// under two concurrent scans and turned an ambiguity refusal into a confident
// wrong entry (the second repo's root made one candidate "not exist").
async function stemExists(repoRoot: string, stem: string): Promise<boolean> {
  const abs = path.join(repoRoot, stem);
  for (const ext of ['', '.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']) {
    try {
      const st = await fs.stat(abs + ext);
      if (st.isFile()) return true;
    } catch {
      /* try next */
    }
  }
  return false;
}

/** `"./src/index.ts"` -> `"src/index"`; leaves an extension-less path alone. */
function stripEntryPrefixes(entry: string): string {
  const withoutDot = entry.replace(/^\.\//, '').replace(/^\//, '');
  return withoutDot.replace(/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|vue)$/, '');
}

function push(list: string[], value: string): void {
  if (value !== '' && !list.includes(value)) list.push(value);
}

/** `/repo/packages/utils` -> `packages/utils`; the root -> `''`. */
function repoRelativeDir(repoRoot: string, dir: string): string {
  const rel = path.relative(repoRoot, dir).split(path.sep).join('/');
  return rel === '.' ? '' : rel;
}

function joinRepoPath(dir: string, rest: string): string {
  return dir === '' ? rest : `${dir}/${rest}`;
}
