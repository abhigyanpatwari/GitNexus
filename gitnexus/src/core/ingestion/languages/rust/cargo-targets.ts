/** Cargo target evidence for the name-guess veto, never a directory heuristic. */
import fs from 'node:fs/promises';
import { readdir } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { glob, escape, type FSOption } from 'glob';
import { canonicalRustIdent } from './visibility.js';
import Parser from 'tree-sitter';
import { SupportedLanguages } from 'gitnexus-shared';
import { getLanguageGrammar } from '../../../tree-sitter/parser-loader.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { readRepoControlFile } from '../../../../config/repo-control-file.js';
import { compareCodeUnits } from '../../../../lib/utils.js';
import { keyedSettings, sortedEntries } from '../resolution-settings.js';
import {
  rustModuleFiles,
  rustModuleNames,
  rustPublicUses,
  type RustGlobCheck,
  type RustModuleDeclaration,
  type RustModuleLink,
  type RustModuleNames,
} from './cargo-module-files.js';

const MAX_FILES = 100_000;
type Table = Record<string, unknown>;
const _require = createRequire(import.meta.url);
/** Loaded on first use, because every run and every parse worker imports this module. */
const toml = () => _require('smol-toml') as typeof import('smol-toml');
// eslint-disable-next-line gitnexus/require-safe-parse -- This parser reads TOML.
const parse = (text: string): Table => toml().parse(text);
const table = (value: unknown): value is Table =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function cargoPackageEdition(
  manifest: string,
  data: Table,
  workspaceEditions?: ReadonlyMap<string, string>,
): string | undefined {
  if (!table(data.package)) return undefined;
  const pkg = data.package;
  const dir = path.posix.dirname(manifest);
  let edition: unknown = pkg.edition ?? '2015';
  if (table(edition) && edition.workspace === true) {
    let workspace =
      typeof pkg.workspace === 'string' ? path.posix.join(dir, pkg.workspace, '.') : dir;
    while (
      !workspaceEditions?.has(workspace) &&
      typeof pkg.workspace !== 'string' &&
      workspace !== '.'
    ) {
      workspace = path.posix.dirname(workspace);
    }
    edition = workspaceEditions?.get(workspace);
  }
  return typeof edition === 'string' && ['2015', '2018', '2021', '2024'].includes(edition)
    ? edition
    : undefined;
}

/** The scanner asks for candidate paths before the file inventory exists.
 * Resolution additionally requires each named target to be in that inventory. */
export function cargoTargetRoots(
  manifest: string,
  content: string,
  files: ReadonlySet<string> | { readonly binaries: (folder: string) => Iterable<string> },
  workspaceEditions?: ReadonlyMap<string, string>,
): readonly string[] | undefined {
  let data: Table;
  try {
    data = parse(content);
  } catch {
    return undefined;
  }
  if (!table(data.package)) return table(data.workspace) ? [] : undefined;
  const pkg = data.package;
  if (typeof pkg.name !== 'string') return undefined;
  if (pkg.build !== undefined && typeof pkg.build !== 'string' && typeof pkg.build !== 'boolean')
    return undefined;
  const dir = path.posix.dirname(manifest);
  const edition = cargoPackageEdition(manifest, data, workspaceEditions);
  const scanning = 'binaries' in files;
  if (edition === undefined && !(scanning && table(pkg.edition) && pkg.edition.workspace === true))
    return undefined;
  const available = (file: string) => scanning || files.has(file);
  const relative = (file: string): string => path.posix.normalize(path.posix.join(dir, file));
  const roots = new Set<string>();
  for (const [kind, folder] of [
    ['lib', 'src'],
    ['bin', 'src/bin'],
    ['test', 'tests'],
    ['bench', 'benches'],
    ['example', 'examples'],
  ] as const) {
    const autoKey = {
      lib: 'autolib',
      bin: 'autobins',
      test: 'autotests',
      bench: 'autobenches',
      example: 'autoexamples',
    }[kind];
    if (pkg[autoKey] !== undefined && typeof pkg[autoKey] !== 'boolean') return undefined;
    const listed = data[kind];
    const explicit = kind === 'lib' && listed !== undefined ? [listed] : (listed ?? []);
    if (!Array.isArray(explicit)) return undefined;
    // Cargo 2015's opt-in discovery rule is PER target kind: an explicit
    // binary does not disable integration tests, examples, benches or the lib.
    const legacy = edition === '2015' && explicit.length > 0;
    const automatic = pkg[autoKey] === true || (pkg[autoKey] !== false && !legacy);
    if (!automatic && explicit.length === 0) continue;
    const discovered = new Map<string, string>();
    if (kind === 'lib') {
      if (available(relative('src/lib.rs'))) discovered.set(pkg.name, relative('src/lib.rs'));
    } else {
      if (kind === 'bin' && available(relative('src/main.rs'))) {
        discovered.set(pkg.name, relative('src/main.rs'));
      }
      const directory = relative(folder);
      const prefix = directory + '/';
      // All four kinds support both name.rs and name/main.rs. A pathless
      // explicit target still needs discovery even with auto-discovery off.
      const infer = automatic || explicit.some((entry) => table(entry) && entry.path === undefined);
      const binaries = scanning && infer ? files.binaries(directory) : [];
      const candidates = scanning ? binaries : files;
      for (const file of candidates) {
        if (!file.startsWith(prefix)) continue;
        const tail = file.slice(prefix.length);
        const match = /^([^/]+)\.rs$/.exec(tail) ?? /^([^/]+)\/main\.rs$/.exec(tail);
        if (match) discovered.set(match[1]!, file);
        if (discovered.size > MAX_FILES) return undefined;
      }
    }
    const overridden = new Set<string>();
    for (const entry of explicit) {
      if (!table(entry)) return undefined;
      const name = kind === 'lib' ? pkg.name : entry.name;
      if (typeof name !== 'string') return undefined;
      if (entry.path !== undefined && typeof entry.path !== 'string') return undefined;
      if (typeof entry.path === 'string' && path.posix.isAbsolute(entry.path)) return undefined;
      const file = typeof entry.path === 'string' ? relative(entry.path) : discovered.get(name);
      if (!file && scanning) continue;
      if (!file || !available(file)) return undefined;
      roots.add(file);
      overridden.add(name);
    }
    if (automatic) {
      for (const [name, file] of discovered) if (!overridden.has(name)) roots.add(file);
    }
  }
  // Build scripts are crates too, even when located outside src/.
  if (typeof pkg.build === 'string') {
    const file = relative(pkg.build);
    if (!available(file)) return undefined;
    if (roots.has(file)) return undefined; // Multiple target roles need separate identities.
    roots.add(file);
  } else if (pkg.build !== false && available(relative('build.rs'))) {
    if (roots.has(relative('build.rs'))) return undefined;
    roots.add(relative('build.rs'));
  }
  return [...roots];
}

export interface RustModuleLocation {
  readonly file: string;
  /** Namespace within this source file; external file modules start empty. */
  readonly module: string;
  readonly declarationStart?: number | null;
  readonly conflicting?: true;
}

const moduleKey = (file: string, module: string): string => JSON.stringify([file, module]);

/** One target's extern prelude. An unknown name can prevent a negative
 * lookup, but only a proven dependency root can supply a module. */
class CargoImports {
  private readonly roots = new Map<string, Set<string>>();
  hasUnknownLibraryName = false;

  *settings() {
    for (const [name, roots] of sortedEntries(this.roots)) {
      yield [name, [...roots].sort(compareCodeUnits)];
    }
  }

  add(name: string, root?: string): void {
    let roots = this.roots.get(name);
    if (!roots) {
      roots = new Set();
      this.roots.set(name, roots);
    }
    if (root !== undefined) roots.add(root);
  }

  get(name: string): ReadonlySet<string> | undefined {
    return this.roots.get(name);
  }

  possibleExternName(name: string): boolean {
    return this.hasUnknownLibraryName || this.roots.has(name);
  }
}

class RustCargoTargets {
  constructor(
    readonly targetsByFile: ReadonlyMap<string, ReadonlySet<string>>,
    readonly rootImports: ReadonlyMap<string, CargoImports>,
    readonly relativeUseByTarget: ReadonlyMap<string, boolean | null>,
    readonly publicUsesByFile: ReadonlyMap<string, ReadonlySet<string>>,
    readonly relativeUseByFile: ReadonlyMap<string, boolean | null>,
    readonly moduleChildren: ReadonlyMap<string, readonly RustModuleLocation[]>,
    readonly moduleParents: ReadonlyMap<string, readonly RustModuleLocation[]>,
    readonly moduleConflicts: readonly string[],
  ) {}
}

/** Resolve only module topology proven by the already-loaded Cargo ASTs. */
export function rustCargoImportedModules(
  config: unknown,
  caller: string,
  importedModule: readonly string[],
  ownerModule: string,
  absolute: boolean,
): readonly RustModuleLocation[] | undefined {
  if (!(config instanceof RustCargoTargets)) return undefined;
  const targets = config.targetsByFile.get(caller);
  if (targets === undefined) return undefined;
  const parts = [...importedModule];
  const head = parts.shift();
  if (head === undefined) return undefined;
  const roots = (): RustModuleLocation[] => [...targets].map((file) => ({ file, module: '' }));
  let locations: readonly RustModuleLocation[];
  if (head === 'crate' || head === '$crate') {
    locations = roots();
  } else if (head === 'self' || head === 'super') {
    locations = [{ file: caller, module: ownerModule }];
    if (head === 'super') parts.unshift(head);
    while (parts[0] === 'super') {
      parts.shift();
      locations = locations.flatMap((location) =>
        location.module !== ''
          ? [{ file: location.file, module: location.module.split('::').slice(0, -1).join('::') }]
          : (config.moduleParents.get(location.file) ?? []),
      );
    }
  } else {
    const local =
      !absolute &&
      config.moduleChildren.get(moduleKey(caller, [ownerModule, head].filter(Boolean).join('::')));
    const mode = config.relativeUseByFile.get(caller);
    const importedRoots = new Set<string>();
    for (const target of targets) {
      for (const file of config.rootImports.get(target)?.get(head) ?? []) importedRoots.add(file);
    }
    const external = [...importedRoots].map((file) => ({ file, module: '' }));
    if (!absolute && mode === null) {
      const legacy = roots().flatMap(
        (root) => config.moduleChildren.get(moduleKey(root.file, head)) ?? [],
      );
      locations = [...(local || external), ...legacy, ...external];
      if (locations.length === 0) return undefined;
    } else if (local && mode !== false) {
      locations = local;
    } else {
      if (importedRoots.size > 0) {
        locations = external;
      } else if (!absolute && mode === false) {
        locations = roots();
        parts.unshift(head);
      } else {
        return undefined;
      }
    }
  }
  for (const part of parts) {
    locations = locations.flatMap((location) => {
      const children =
        config.moduleChildren.get(
          moduleKey(location.file, [location.module, part].filter(Boolean).join('::')),
        ) ?? [];
      // A unique descendant cannot repair an ambiguous parent.
      return location.conflicting
        ? children.map((child) => ({ ...child, conflicting: true as const }))
        : children;
    });
  }
  return [
    ...new Map(
      locations.map((location) => [moduleKey(location.file, location.module), location]),
    ).values(),
  ];
}

/** null retains mixed-edition ownership; undefined means no Cargo edition proof. */
export function rustUsesRelativeImportPaths(
  config: unknown,
  file: string,
): boolean | null | undefined {
  return config instanceof RustCargoTargets ? config.relativeUseByFile.get(file) : undefined;
}

/** Read Cargo's existing logical child links, including files omitted by the graph scanner. */
export function rustCargoModuleDeclarations(
  config: unknown,
): ReadonlyMap<string, readonly RustModuleDeclaration[]> | undefined {
  if (!(config instanceof RustCargoTargets)) return undefined;
  const files = new Map<string, RustModuleDeclaration[]>();
  for (const file of config.targetsByFile.keys()) files.set(file, []);
  for (const [key, children] of config.moduleChildren) {
    const [file, module] = JSON.parse(key) as [string, string];
    const parts = module.split('::');
    const name = parts.pop()!;
    const owner = parts.join('::');
    for (const child of children) {
      files.get(file)?.push({
        name,
        owner,
        inline: child.module !== '',
        resolvedFile: child.file,
        declarationStart: child.declarationStart,
        ...(child.conflicting && { conflicting: true }),
      });
    }
  }
  return files;
}

/** A repository directory can supply the conventional crate name of a sibling library. */
export class RustLayoutCrateName {
  constructor(
    readonly name: string | undefined,
    readonly moduleConflicts: readonly string[] = [],
  ) {}
}

export function isRustCargoTargetConfig(config: unknown): boolean {
  return config instanceof RustCargoTargets;
}

// A module walk can stop after all manifests and their dependencies were
// read. The union of extern names can still rule out a crate, but cannot
// establish a module target or prove that two files belong to one crate.
class RustExternPrelude {
  constructor(
    readonly imports: RustCargoTargets['rootImports'],
    readonly relativeUseByTarget: RustCargoTargets['relativeUseByTarget'],
    readonly moduleConflicts: readonly string[],
  ) {}
}

/** File names only. A pruned owner can invalidate implicit module lookup
 * without supplying source, symbols or Cargo membership. */
export function rustModuleConflicts(config: unknown): readonly string[] {
  return config instanceof RustCargoTargets ||
    config instanceof RustExternPrelude ||
    config instanceof RustLayoutCrateName
    ? config.moduleConflicts
    : [];
}

/** The no-op check needs Cargo's target, edition and extern-name evidence.
 * Avoid parsing the module tree just to recover those facts. */
export async function loadRustManifestConfig(repoPath: string) {
  const conflicts: string[] = [];
  const workspace = await readCargoWorkspace(repoPath, conflicts);
  return workspace?.prelude ?? loadRustLayout(repoPath, conflicts);
}

export function* rustResolutionSettings(config: unknown) {
  // A second owner may be invisible to the ordinary file drift check.
  for (const file of rustModuleConflicts(config)) yield ['module-conflict', file];
  if (config instanceof RustLayoutCrateName) {
    if (config.name !== undefined) yield ['layout', config.name];
    return;
  }
  if (!(config instanceof RustCargoTargets || config instanceof RustExternPrelude)) return;
  yield* keyedSettings('target', config.relativeUseByTarget);
  const imports = config instanceof RustCargoTargets ? config.rootImports : config.imports;
  for (const [target, names] of sortedEntries(imports)) {
    yield ['extern', target, names.hasUnknownLibraryName];
    yield* names.settings();
  }
}

export async function loadRustResolutionConfig(repoPath: string): Promise<unknown> {
  const conflicts: string[] = [];
  const workspace = await readCargoWorkspace(repoPath, conflicts);
  if (!workspace) return loadRustLayout(repoPath, conflicts);
  // Even an incomplete module walk can retain the manifest's extern prelude.
  return (await resolveCargoWorkspace(workspace)) ?? workspace.prelude;
}

async function loadRustLayout(repoPath: string, conflicts: readonly string[]) {
  // An unsupported manifest can name its targets independently of the directory.
  const manifestMissing = await fs.lstat(path.join(repoPath, 'Cargo.toml')).then(
    () => false,
    (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
  );
  if (!manifestMissing && conflicts.length === 0) return undefined;
  const name = manifestMissing
    ? path.basename(path.resolve(repoPath)).replaceAll('-', '_')
    : undefined;
  return new RustLayoutCrateName(name, conflicts);
}

/** A dependency in the extern prelude can share its name with a value or a
 * macro. Unavailable target information cannot exclude that possibility. */
export function rustCargoMayImportCrate(config: unknown, file: string, name: string): boolean {
  if (config instanceof RustExternPrelude) {
    for (const imported of config.imports.values())
      if (imported.possibleExternName(name)) return true;
    return false;
  }
  if (!(config instanceof RustCargoTargets)) return true;
  const roots = config.targetsByFile.get(file);
  if (!roots?.size) return true;
  for (const root of roots) {
    if (config.rootImports.get(root)?.possibleExternName(name) !== false) return true;
  }
  return false;
}

/** External crate roots available under this name for this target. */
export function rustCargoExternalRoots(
  config: unknown,
  root: string,
  name: string,
): ReadonlySet<string> | undefined {
  if (!(config instanceof RustCargoTargets)) return undefined;
  return config.rootImports.get(root)?.get(name) ?? new Set();
}

/** Exact public-use evidence, independent of the capture's coarse reexport kind. */
export function rustCargoPubliclyReexports(
  config: unknown,
  file: string,
  module: string,
  target: string,
  kind: string,
  name: string,
): boolean {
  return (
    config instanceof RustCargoTargets &&
    config.publicUsesByFile.get(file)?.has(JSON.stringify([module, target, kind, name])) === true
  );
}

/** Positive evidence that this import names this library's ROOT, not a module
 *  elsewhere (or a binary/test entry point that cannot be imported as a lib). */
export function rustImportNamesCargoRoot(
  config: unknown,
  caller: string,
  candidate: string,
  importedModule: string,
): boolean {
  if (!(config instanceof RustCargoTargets)) return false;
  const segments = importedModule.split('::').filter(Boolean);
  if (segments.length !== 1) return false;
  for (const target of config.targetsByFile.get(caller) ?? []) {
    if (config.rootImports.get(target)?.get(segments[0]!)?.has(candidate)) return true;
  }
  return false;
}

/** Every known membership must identify this file as the entry point. A file
 *  shared as a module in another target does not have a single root role. */
export function rustIsExclusiveCargoRoot(config: unknown, file: string): boolean {
  if (!(config instanceof RustCargoTargets)) return false;
  const targets = config.targetsByFile.get(file);
  return targets?.size === 1 && targets.has(file);
}

/** Establish crate identity before the existing module-path plausibility test. */
export function rustImportReachesCargoTarget(
  config: unknown,
  caller: string,
  candidate: string,
  importedModule: string,
): boolean {
  if (!(config instanceof RustCargoTargets)) return false;
  const name = importedModule.split('::').filter(Boolean)[0];
  if (!name) return false;
  const candidates = config.targetsByFile.get(candidate);
  for (const target of config.targetsByFile.get(caller) ?? []) {
    for (const imported of config.rootImports.get(target)?.get(name) ?? []) {
      if (candidates?.has(imported)) return true;
    }
  }
  return false;
}

/** Import names are target/package-relative. A dependency alias in another
 *  package must not authorize a guess here merely because its spelling matches. */
function cargoRootImports(
  manifests: ReadonlyMap<string, Table>,
  targets: ReadonlyMap<string, readonly string[]>,
): Map<string, CargoImports> {
  const libraries = new Map<string, { root: string; name: string }>();
  for (const [manifest, data] of manifests) {
    if (!table(data.package)) continue;
    const lib = table(data.lib) ? data.lib : undefined;
    if (!lib && data.package.autolib === false) continue;
    const root = path.posix.join(
      path.posix.dirname(manifest),
      typeof lib?.path === 'string' ? lib.path : 'src/lib.rs',
    );
    const name = lib?.name ?? data.package.name;
    if (typeof name === 'string' && targets.get(manifest)?.includes(root)) {
      libraries.set(manifest, {
        root,
        name: name.replaceAll('-', '_'),
      });
    }
  }
  const result = new Map<string, CargoImports>();
  for (const [manifest, data] of manifests) {
    if (!table(data.package)) continue;
    const dir = path.posix.dirname(manifest);
    let workspace =
      typeof data.package.workspace === 'string'
        ? path.posix.join(dir, data.package.workspace, '.')
        : dir;
    while (
      !table(manifests.get(path.posix.join(workspace, 'Cargo.toml'))?.workspace) &&
      typeof data.package.workspace !== 'string' &&
      workspace !== '.'
    )
      workspace = path.posix.dirname(workspace);
    const workspaceData = manifests.get(path.posix.join(workspace, 'Cargo.toml'))?.workspace;
    const workspaceDeps =
      table(workspaceData) && table(workspaceData.dependencies) ? workspaceData.dependencies : {};
    const sections = [
      data,
      ...(table(data.target) ? Object.values(data.target).filter(table) : []),
    ];
    for (const target of targets.get(manifest) ?? []) {
      let imports = result.get(target);
      if (!imports) {
        imports = new CargoImports();
        result.set(target, imports);
      }
      const own = libraries.get(manifest);
      const buildRoot = path.posix.join(
        dir,
        typeof data.package.build === 'string' ? data.package.build : 'build.rs',
      );
      const isBuild = data.package.build !== false && target === buildRoot;
      if (own && !isBuild) imports.add(own.name, own.root);
      for (const section of sections) {
        // Libraries/binaries can also compile as unit-test targets, so retain
        // dev dependencies across cfg modes. Build scripts have their own
        // dependency namespace and cannot import the package's own library.
        const kinds = isBuild ? ['build-dependencies'] : ['dependencies', 'dev-dependencies'];
        for (const kind of kinds) {
          const deps = section[kind];
          if (!table(deps)) continue;
          for (const [key, declared] of Object.entries(deps)) {
            const inherited = table(declared) && declared.workspace === true;
            const dep = inherited ? workspaceDeps[key] : declared;
            const baseDir = inherited ? workspace : dir;
            const dependency =
              table(dep) && typeof dep.path === 'string'
                ? libraries.get(path.posix.join(baseDir, dep.path, 'Cargo.toml'))
                : undefined;
            // Cargo uses the dependency key whenever `package` is explicit,
            // even if it equals the package name and [lib].name differs.
            const renamed = table(dep) && typeof dep.package === 'string';
            // Without a rename, [lib].name need not match the package key.
            // An unindexed manifest cannot disprove any particular name.
            if (renamed) imports.add(key.replaceAll('-', '_'), dependency?.root);
            else if (dependency) imports.add(dependency.name, dependency.root);
            else imports.hasUnknownLibraryName = true;
          }
        }
      }
    }
  }
  return result;
}

/** The Cargo target roots whose crates hold `file`; undefined without that proof. */
export function rustCargoTargetRoots(
  config: unknown,
  file: string,
): ReadonlySet<string> | undefined {
  return config instanceof RustCargoTargets ? config.targetsByFile.get(file) : undefined;
}

/**
 * Can the glob `path`, written in `module` of `file`, bring in one of `names`?
 * Only modules of `file`'s own crate are proof it cannot: each names none of
 * them itself, by item or import of any visibility (a child sees its parent's
 * private ones), and globs none that could. Any other target may.
 */
function globMaySupply(
  config: RustCargoTargets,
  namesByModule: ReadonlyMap<string, RustModuleNames>,
  file: string,
  module: string,
  path: string,
  names: ReadonlySet<string>,
  seen = new Set<string>(),
): boolean {
  const parts = path.split('::').filter(Boolean).map(canonicalRustIdent);
  const locations = rustCargoImportedModules(config, file, parts, module, path.startsWith('::'));
  if (locations === undefined || locations.length === 0) return true;
  return locations.some((location) => {
    if (rustFilesShareCargoTarget(config, file, location.file) !== true) return true;
    const key = moduleKey(location.file, location.module);
    if (seen.has(key)) return false;
    seen.add(key);
    const own = namesByModule.get(key);
    if (own === undefined || [...names].some((name) => own.names.has(name))) return true;
    return own.globs.some((glob) => {
      const head = canonicalRustIdent(glob.split('::').find(Boolean) ?? '');
      if (['std', 'core', 'alloc'].includes(head) && !own.names.has(head)) return false;
      return globMaySupply(
        config,
        namesByModule,
        location.file,
        location.module,
        glob,
        names,
        seen,
      );
    });
  });
}

/** Undefined means no complete membership proof; never interpret it as disjoint. */
export function rustFilesShareCargoTarget(
  config: unknown,
  caller: string,
  candidate: string,
): boolean | undefined {
  if (!(config instanceof RustCargoTargets)) return undefined;
  const callers = config.targetsByFile.get(caller);
  const candidates = config.targetsByFile.get(candidate);
  if (!callers || !candidates) return undefined;
  return [...callers].some((root) => candidates.has(root));
}

/** The scanner may omit build/mod.rs when its sibling build.rs exists.
 * Observe the manifest walk's existing entries for all target layouts
 * so we can detect E0761 without an extra probe or reading the hidden source. */
function observeBuildOwners(root: string, conflicts: string[]): FSOption {
  const pending = new Set<string>();
  return {
    readdir(directory, options, done) {
      readdir(directory, options, (error, entries) => {
        if (!error) {
          const present = (name: string) =>
            entries.some((e) => e.name === name && (e.isFile() || e.isSymbolicLink()));
          if (pending.delete(directory) && present('mod.rs')) {
            const stem = path.relative(root, directory).split(path.sep).join('/');
            conflicts.push(stem + '.rs', stem + '/mod.rs');
          }
          if (pending.size < MAX_FILES && present('build.rs')) {
            // A lone build script has no parent. A manifest, a sibling
            // entry point or a source tree can make it a module as well.
            const hasModuleParent =
              directory !== root ||
              present('Cargo.toml') ||
              entries.some(
                (entry) =>
                  (entry.name === 'src' && entry.isDirectory()) ||
                  (entry.name !== 'build.rs' &&
                    entry.name.endsWith('.rs') &&
                    (entry.isFile() || entry.isSymbolicLink())),
              );
            if (hasModuleParent) pending.add(path.join(directory, 'build'));
          }
        }
        done(error, entries);
      });
    },
  };
}

const CARGO_ARTIFACT_DIRS = ['debug', 'release', 'incremental', 'doc', 'tmp', '.fingerprint'];

/** One bounded inventory shared by manifest discovery and the module walk. */
class CargoSources {
  readonly files = new Set<string>();

  constructor(
    private readonly root: string,
    readonly moduleConflicts: string[],
  ) {}

  async collectManifests(): Promise<string[] | undefined> {
    const { root, files } = this;
    const manifests: string[] = [];
    const conflicts: string[] = [];
    const inventory = glob.iterate('**/Cargo.toml', {
      // Cargo metadata must include targets the graph scanner omits (notably
      // src/bin). An omitted target can share a source file with another crate.
      cwd: root,
      nodir: true,
      follow: false,
      posix: true,
      dot: true,
      fs: observeBuildOwners(root, conflicts),
      // Match excluded directories before descending so ordinary files
      // never need a full-path glob check. Only paths below this root count.
      ignore: {
        childrenIgnored(entry) {
          if (entry.fullpath() === root) return false;
          if (entry.isNamed('.git') || entry.isNamed('node_modules') || entry.isNamed('.gitnexus'))
            return true;
          const parent = entry.parent;
          if (!parent?.isNamed('target') || parent.fullpath() === root) return false;
          return CARGO_ARTIFACT_DIRS.some((name) => entry.isNamed(name));
        },
      },
    });
    try {
      for await (const entry of inventory) {
        if (files.size >= MAX_FILES) return undefined;
        files.add(entry);
        manifests.push(entry);
      }
    } finally {
      // A cap or I/O failure still publishes a layout snapshot. Outstanding
      // readdir callbacks must never mutate that snapshot after this point.
      for (const file of conflicts.sort(compareCodeUnits)) this.moduleConflicts.push(file);
    }
    if (manifests.length === 0) return undefined;
    // Artifact-layout pruning (`target/debug`, `target/release`, …) must not
    // erase a source path whose segment is named `target` (`src/target/mod.rs`,
    // `[lib] path = "target/entry.rs"`, `src/bin/target/main.rs`). Re-scan
    // Cargo's auto-target slots without that filter.
    for (const manifest of manifests) {
      for await (const entry of glob.iterate(
        [
          'src/lib.rs',
          'src/main.rs',
          'src/bin/*.rs',
          'src/bin/*/main.rs',
          'tests/*.rs',
          'tests/*/main.rs',
          'benches/*.rs',
          'benches/*/main.rs',
          'examples/*.rs',
          'examples/*/main.rs',
          'build.rs',
        ],
        {
          cwd: path.join(root, path.posix.dirname(manifest)),
          nodir: true,
          follow: false,
          posix: true,
        },
      )) {
        if (files.size >= MAX_FILES) return undefined;
        files.add(path.posix.join(path.posix.dirname(manifest), entry));
      }
    }
    return manifests;
  }

  async read(file: string): Promise<string> {
    const { root } = this;
    const requested = path.resolve(root, file);
    const absolute = await fs.realpath(requested);
    const rel = path.relative(root, absolute);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      throw new Error('Cargo module outside repository');
    }
    if (absolute !== requested) throw new Error('Cargo module alias has unknown membership');
    // The shared reader validates its opened descriptor and bounds streamed
    // bytes; the outer realpath check is a separate containment/alias guard.
    const content = await readRepoControlFile(root, file);
    if (content === null) throw new Error('Cargo source disappeared');
    return content;
  }

  // Manifest discovery prunes artifacts, but explicit source paths and mod
  // declarations are authoritative candidates even beneath a `target` folder.
  // Probe only those literal paths; never crawl the artifact tree recursively.
  async discover(candidates: Iterable<string>): Promise<void> {
    const { root, files } = this;
    const patterns = [...candidates].map((file) => {
      if (
        path.posix.isAbsolute(file) ||
        file === '..' ||
        file.startsWith('../') ||
        file.includes('\\')
      )
        throw new Error('Cargo source outside repository');
      if (
        !file.endsWith('.rs') ||
        file
          .split('/')
          .some((part) => ['.git', '.gitnexus', 'node_modules'].includes(part.toLowerCase()))
      )
        throw new Error('Cargo source excluded from inventory');
      return escape(file);
    });
    for await (const entry of glob.iterate(patterns, {
      cwd: root,
      nodir: true,
      follow: false,
      posix: true,
      dot: true,
    })) {
      if (files.size >= MAX_FILES) throw new Error('Cargo file limit');
      files.add(entry);
    }
  }
}

// A dependency alias can replace a std/core/alloc extern-prelude entry.
// In that case the module walker cannot identify standard macros safely.
function shadowsStandardCrate(data: Table): boolean {
  const sections = [data, ...(table(data.target) ? Object.values(data.target).filter(table) : [])];
  return sections.some((section) =>
    ['dependencies', 'dev-dependencies', 'build-dependencies'].some((kind) => {
      const deps = section[kind];
      return table(deps) && ['std', 'core', 'alloc'].some((name) => Object.hasOwn(deps, name));
    }),
  );
}

function explicitCargoPaths(manifests: ReadonlyMap<string, Table>): Set<string> {
  const paths = new Set<string>();
  for (const [manifest, data] of manifests) {
    const dir = path.posix.dirname(manifest);
    const explicit = [
      data.lib,
      ...['bin', 'test', 'bench', 'example'].flatMap((kind) =>
        Array.isArray(data[kind]) ? data[kind] : [],
      ),
    ];
    for (const entry of explicit) {
      if (table(entry) && typeof entry.path === 'string') {
        paths.add(path.posix.join(dir, entry.path));
      }
    }
    if (table(data.package) && typeof data.package.build === 'string') {
      paths.add(path.posix.join(dir, data.package.build));
    }
    if (paths.size > MAX_FILES) throw new Error('Cargo file limit');
  }
  return paths;
}

// A shared root or module can be reached from packages with different editions.
function recordRelativeUse(
  index: Map<string, boolean | null>,
  file: string,
  relative: boolean | null,
): void {
  const previous = index.get(file);
  index.set(file, previous === undefined || previous === relative ? relative : null);
}

async function collectCargoRoots(sources: CargoSources) {
  const manifests = await sources.collectManifests();
  if (manifests === undefined) return undefined;
  const contents = new Map<string, string>();
  const manifestData = new Map<string, Table>();
  const workspaceEditions = new Map<string, string>();
  for (const manifest of manifests) {
    const content = await sources.read(manifest);
    contents.set(manifest, content);
    const data = parse(content);
    if (shadowsStandardCrate(data)) return undefined;
    manifestData.set(manifest, data);
    if (
      table(data.workspace) &&
      table(data.workspace.package) &&
      typeof data.workspace.package.edition === 'string'
    ) {
      workspaceEditions.set(path.posix.dirname(manifest), data.workspace.package.edition);
    }
  }
  const paths = explicitCargoPaths(manifestData);
  if (paths.size > 0) await sources.discover(paths);

  const relativeUseByTarget = new Map<string, boolean | null>();
  const targetsByManifest = new Map<string, readonly string[]>();
  for (const [manifest, content] of contents) {
    const targets = cargoTargetRoots(manifest, content, sources.files, workspaceEditions);
    if (targets === undefined) return undefined;
    targetsByManifest.set(manifest, targets);
    const relative =
      cargoPackageEdition(manifest, manifestData.get(manifest)!, workspaceEditions) !== '2015';
    for (const target of targets) recordRelativeUse(relativeUseByTarget, target, relative);
  }
  return { relativeUseByTarget, rootImports: cargoRootImports(manifestData, targetsByManifest) };
}

async function walkCargoModules(
  sources: CargoSources,
  relativeUseByTarget: ReadonlyMap<string, boolean | null>,
  rootImports: RustCargoTargets['rootImports'],
): Promise<RustCargoTargets | undefined> {
  const parser = new Parser();
  parser.setLanguage(getLanguageGrammar(SupportedLanguages.Rust));
  const targetsByFile = new Map<string, Set<string>>();
  const publicUsesByFile = new Map<string, ReadonlySet<string>>();
  const relativeUseByFile = new Map<string, boolean | null>();
  const moduleChildren = new Map<string, Map<string, RustModuleLocation>>();
  const moduleParents = new Map<string, Map<string, RustModuleLocation>>();
  const addLocation = (
    index: Map<string, Map<string, RustModuleLocation>>,
    key: string,
    location: RustModuleLocation,
  ): void => {
    let entries = index.get(key);
    if (entries === undefined) index.set(key, (entries = new Map()));
    const address = moduleKey(location.file, location.module);
    const previous = entries.get(address);
    if (!previous) {
      entries.set(address, location);
      return;
    }
    // Conditional declarations can agree on a file but differ on lint scope
    // or E0761. An explicit path cannot clear an implicit sibling's conflict.
    entries.set(address, {
      ...location,
      declarationStart:
        previous.declarationStart === location.declarationStart ? location.declarationStart : null,
      ...(previous.conflicting && { conflicting: true }),
    });
  };
  // A file may be reached conventionally AND through #[path]. Those have
  // different submodule bases, so cache and visit both contexts separately.
  const childrenByFile = new Map<string, NonNullable<ReturnType<typeof rustModuleFiles>>>();
  const conflictingFiles = new Set(sources.moduleConflicts);
  const namesByModule = new Map<string, RustModuleNames>();
  const globChecks: { readonly file: string; readonly check: RustGlobCheck }[] = [];

  async function childrenFor(
    key: string,
    file: string,
    ownsDirectory: boolean,
    isCrateRoot: boolean,
  ) {
    const cached = childrenByFile.get(key);
    if (cached) return cached;
    const tree = parseSourceSafe(parser, await sources.read(file));
    const missing = new Set<string>();
    const moduleLinks: RustModuleLink[] = [];
    const checks: RustGlobCheck[] = [];
    const options = { isCrateRoot, moduleLinks, globChecks: checks, conflictingFiles };
    let result = rustModuleFiles(tree.rootNode, file, ownsDirectory, sources.files, {
      ...options,
      missingFiles: missing,
    });
    if (result === undefined && missing.size > 0) {
      await sources.discover(missing);
      moduleLinks.length = 0;
      checks.length = 0;
      result = rustModuleFiles(tree.rootNode, file, ownsDirectory, sources.files, options);
    }
    if (result === undefined) return undefined;
    publicUsesByFile.set(file, rustPublicUses(tree.rootNode));
    for (const [module, names] of rustModuleNames(tree.rootNode)) {
      namesByModule.set(moduleKey(file, module), names);
    }
    globChecks.push(...checks.map((check) => ({ file, check })));
    for (const link of moduleLinks) {
      addLocation(moduleChildren, moduleKey(file, link.module), {
        file: link.file,
        module: link.inline ? link.module : '',
        declarationStart: link.declarationStart,
        ...(link.conflicting && { conflicting: true }),
      });
      if (!link.inline) {
        addLocation(moduleParents, link.file, {
          file,
          module: link.module.split('::').slice(0, -1).join('::'),
        });
      }
    }
    childrenByFile.set(key, result);
    return result;
  }

  let visits = 0;
  async function visitTarget(target: string, relative: boolean | null): Promise<boolean> {
    const pending = [{ file: target, ownsDirectory: true }];
    const visited = new Set<string>();
    while (pending.length > 0) {
      if (++visits > MAX_FILES) return false;
      const { file, ownsDirectory } = pending.pop()!;
      const isCrateRoot = file === target;
      const kind = ownsDirectory ? 'owned' : 'module';
      const key = `${isCrateRoot ? 'root' : kind}:${file}`;
      if (visited.has(key)) continue;
      visited.add(key);
      let owners = targetsByFile.get(file);
      if (!owners) targetsByFile.set(file, (owners = new Set()));
      owners.add(target);
      recordRelativeUse(relativeUseByFile, file, relative);
      const children = await childrenFor(key, file, ownsDirectory, isCrateRoot);
      if (children === undefined) return false;
      pending.push(...children);
    }
    return true;
  }

  for (const [target, relative] of relativeUseByTarget) {
    if (!(await visitTarget(target, relative))) return undefined;
  }
  const config = new RustCargoTargets(
    targetsByFile,
    rootImports,
    relativeUseByTarget,
    publicUsesByFile,
    relativeUseByFile,
    new Map([...moduleChildren].map(([key, entries]) => [key, [...entries.values()]])),
    new Map([...moduleParents].map(([key, entries]) => [key, [...entries.values()]])),
    sources.moduleConflicts,
  );
  for (const { file, check } of globChecks) {
    if (globMaySupply(config, namesByModule, file, check.module, check.path, check.names)) {
      return undefined;
    }
  }
  return config;
}

/**
 * Static, bounded, one-shot provider loader. No cargo/rustc, build scripts,
 * repository wrappers, or network. Parse only files reachable from Cargo roots.
 * Unknown expansion anywhere can add shared membership, so it invalidates the
 * negative proof for this snapshot rather than producing a partial veto.
 */
export async function loadRustCargoTargets(
  repoPath: string,
  onImports?: (imports: RustCargoTargets['rootImports']) => void,
): Promise<unknown> {
  const workspace = await readCargoWorkspace(repoPath);
  if (!workspace) return undefined;
  onImports?.(workspace.prelude.imports);
  return resolveCargoWorkspace(workspace);
}

interface CargoWorkspace {
  sources: CargoSources;
  prelude: RustExternPrelude;
}

async function resolveCargoWorkspace({ sources, prelude }: CargoWorkspace) {
  try {
    return await walkCargoModules(sources, prelude.relativeUseByTarget, prelude.imports);
  } catch {
    return undefined;
  }
}

// Keep filename evidence even when no manifest exists or Cargo metadata
// is unusable. Both the no-op probe and full resolution consume the same list.
async function readCargoWorkspace(
  repoPath: string,
  conflicts: string[] = [],
): Promise<CargoWorkspace | undefined> {
  toml(); // Fail here on a broken install. The handler below treats an error as an unusable manifest.
  try {
    const sources = new CargoSources(await fs.realpath(repoPath), conflicts);
    const roots = await collectCargoRoots(sources);
    if (roots === undefined) return undefined;
    return {
      sources,
      prelude: new RustExternPrelude(roots.rootImports, roots.relativeUseByTarget, conflicts),
    };
  } catch {
    // I/O, parse or containment failure cannot establish target separation.
    return undefined;
  }
}
