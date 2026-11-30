/** Cargo target evidence for the name-guess veto, never a directory heuristic. */
import fs from 'node:fs/promises';
import path from 'node:path';
import { glob, escape } from 'glob';
import { parse } from 'smol-toml';
import Parser from 'tree-sitter';
import { SupportedLanguages } from 'gitnexus-shared';
import { getLanguageGrammar } from '../../../tree-sitter/parser-loader.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { readRepoControlFile } from '../../../../config/repo-control-file.js';
import { rustModuleFiles, rustPublicUses, type RustModuleLink } from './cargo-module-files.js';

const MAX_FILES = 100_000;
type Table = Record<string, unknown>;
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

/** A target is identified by its entry file, not its package directory. */
export function cargoTargetRoots(
  manifest: string,
  content: string,
  files: ReadonlySet<string>,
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
  if (edition === undefined) return undefined;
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
    const discovered = new Map<string, string>();
    if (kind === 'lib') {
      if (files.has(relative('src/lib.rs'))) discovered.set(pkg.name, relative('src/lib.rs'));
    } else {
      if (kind === 'bin' && files.has(relative('src/main.rs'))) {
        discovered.set(pkg.name, relative('src/main.rs'));
      }
      const prefix = `${relative(folder)}/`;
      for (const file of files) {
        if (!file.startsWith(prefix)) continue;
        const tail = file.slice(prefix.length);
        const match = /^([^/]+)\.rs$/.exec(tail) ?? /^([^/]+)\/main\.rs$/.exec(tail);
        if (match) discovered.set(match[1]!, file);
      }
    }
    const explicit = data[kind] === undefined ? [] : kind === 'lib' ? [data[kind]] : data[kind];
    if (!Array.isArray(explicit)) return undefined;
    // Cargo 2015's opt-in discovery rule is PER target kind: an explicit
    // binary does not disable integration tests, examples, benches or the lib.
    const legacy = edition === '2015' && explicit.length > 0;
    const overridden = new Set<string>();
    for (const entry of explicit) {
      if (!table(entry)) return undefined;
      const name = kind === 'lib' ? pkg.name : entry.name;
      if (typeof name !== 'string') return undefined;
      if (entry.path !== undefined && typeof entry.path !== 'string') return undefined;
      if (typeof entry.path === 'string' && path.posix.isAbsolute(entry.path)) return undefined;
      const file = typeof entry.path === 'string' ? relative(entry.path) : discovered.get(name);
      if (!file || !files.has(file)) return undefined;
      roots.add(file);
      overridden.add(name);
    }
    if (pkg[autoKey] === true || (pkg[autoKey] !== false && !legacy)) {
      for (const [name, file] of discovered) if (!overridden.has(name)) roots.add(file);
    }
  }
  // Build scripts are crates too, even when located outside src/.
  if (typeof pkg.build === 'string') {
    const file = relative(pkg.build);
    if (!files.has(file)) return undefined;
    if (roots.has(file)) return undefined; // Multiple target roles need separate identities.
    roots.add(file);
  } else if (pkg.build !== false && files.has(relative('build.rs'))) {
    if (roots.has(relative('build.rs'))) return undefined;
    roots.add(relative('build.rs'));
  }
  return [...roots];
}

export interface RustModuleLocation {
  readonly file: string;
  /** Namespace within this source file; external file modules start empty. */
  readonly module: string;
}

const moduleKey = (file: string, module: string): string => JSON.stringify([file, module]);

class RustCargoTargets {
  constructor(
    readonly targetsByFile: ReadonlyMap<string, ReadonlySet<string>>,
    readonly rootImports: ReadonlyMap<string, ReadonlyMap<string, ReadonlySet<string>>>,
    readonly publicUsesByFile: ReadonlyMap<string, ReadonlySet<string>>,
    readonly relativeUseByFile: ReadonlyMap<string, boolean | null>,
    readonly moduleChildren: ReadonlyMap<string, readonly RustModuleLocation[]>,
    readonly moduleParents: ReadonlyMap<string, readonly RustModuleLocation[]>,
    /** Files holding a construct whose expansion may declare modules unseen. */
    readonly opaqueFiles: ReadonlySet<string> = new Set(),
  ) {}
}

/**
 * Membership is a proof only when no file can declare a module the walk did
 * not see. Every negative answer (two files share no target, a file is the sole
 * root of its target) needs that; an incomplete config answers as no config.
 */
function proven(config: unknown): config is RustCargoTargets {
  return config instanceof RustCargoTargets && config.opaqueFiles.size === 0;
}

/**
 * Resolve only module topology proven by the already-loaded Cargo ASTs. A step
 * that finds no child below an opaque file is unknown (undefined), not absent:
 * the module may come from a macro or attribute the loader could not read.
 */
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
  return walkCargoModules(config, locations, parts);
}

/**
 * The modules `path` names below `rootFile`, a Cargo target root, as Cargo's
 * module tree declares them (`#[path]` included); undefined without that proof.
 */
export function rustCargoModuleLocations(
  config: unknown,
  rootFile: string,
  path: readonly string[],
): readonly RustModuleLocation[] | undefined {
  if (!(config instanceof RustCargoTargets)) return undefined;
  if (config.targetsByFile.get(rootFile)?.has(rootFile) !== true) return undefined;
  return walkCargoModules(config, [{ file: rootFile, module: '' }], path);
}

/**
 * Follow `parts` down Cargo's module tree from `start`. A module whose file
 * holds unknown expansions may declare children no parse sees, so a missing
 * child there is unknown, not absent, even where another location has it.
 */
function walkCargoModules(
  config: RustCargoTargets,
  start: readonly RustModuleLocation[],
  parts: readonly string[],
): readonly RustModuleLocation[] | undefined {
  let locations = start;
  for (const part of parts) {
    const next: RustModuleLocation[] = [];
    for (const location of locations) {
      const children =
        config.moduleChildren.get(
          moduleKey(location.file, [location.module, part].filter(Boolean).join('::')),
        ) ?? [];
      if (children.length === 0 && config.opaqueFiles.has(location.file)) return undefined;
      next.push(...children);
    }
    locations = next;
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
    proven(config) &&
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
  if (!proven(config)) return false;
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
  if (!proven(config)) return false;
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
  if (!proven(config)) return false;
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
): Map<string, Map<string, Set<string>>> {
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
  const result = new Map<string, Map<string, Set<string>>>();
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
      if (!imports) result.set(target, (imports = new Map()));
      const add = (name: string, root: string) => {
        let roots = imports.get(name);
        if (!roots) imports.set(name, (roots = new Set()));
        roots.add(root);
      };
      const own = libraries.get(manifest);
      const buildRoot = path.posix.join(
        dir,
        typeof data.package.build === 'string' ? data.package.build : 'build.rs',
      );
      const isBuild = data.package.build !== false && target === buildRoot;
      if (own && !isBuild) add(own.name, own.root);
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
            if (!table(dep) || typeof dep.path !== 'string') continue;
            const dependency = libraries.get(
              path.posix.join(inherited ? workspace : dir, dep.path, 'Cargo.toml'),
            );
            if (!dependency) continue;
            // Cargo uses the dependency key whenever `package` is explicit,
            // even if it equals the package name and [lib].name differs.
            const renamed = typeof dep.package === 'string';
            add(renamed ? key.replaceAll('-', '_') : dependency.name, dependency.root);
          }
        }
      }
    }
  }
  return result;
}

/**
 * Positive membership only: both files were reached from one target root. Sound
 * on an incomplete tree, where an unseen module can add membership but never
 * take a reached file out of its target.
 */
export function rustFilesKnownToShareTarget(
  config: unknown,
  first: string,
  second: string,
): boolean {
  if (!(config instanceof RustCargoTargets)) return false;
  const targets = config.targetsByFile.get(second);
  return [...(config.targetsByFile.get(first) ?? [])].some((root) => targets?.has(root) === true);
}

/**
 * Crate roots `name` names in `file`'s extern prelude: a Cargo path dependency,
 * the package's library, or a crate-root `extern crate … as name;`. Positive
 * facts only, so sound on an incomplete config; empty when nothing is known.
 */
export function rustCargoExternRoots(
  config: unknown,
  file: string,
  name: string,
): readonly string[] {
  if (!(config instanceof RustCargoTargets)) return [];
  const roots = new Set<string>();
  for (const target of config.targetsByFile.get(file) ?? []) {
    for (const root of config.rootImports.get(target)?.get(name) ?? []) roots.add(root);
  }
  return [...roots];
}

/** Undefined means no complete membership proof; never interpret it as disjoint. */
export function rustFilesShareCargoTarget(
  config: unknown,
  caller: string,
  candidate: string,
): boolean | undefined {
  if (!proven(config)) return undefined;
  const callers = config.targetsByFile.get(caller);
  const candidates = config.targetsByFile.get(candidate);
  if (!callers || !candidates) return undefined;
  return [...callers].some((root) => candidates.has(root));
}

/**
 * Static, bounded, one-shot provider loader. No cargo/rustc, build scripts,
 * repository wrappers, or network. Parse only files reachable from Cargo roots.
 * Unknown expansion anywhere can add shared membership, so it invalidates the
 * negative proof for this snapshot rather than producing a partial veto.
 */
export async function loadRustCargoTargets(repoPath: string): Promise<unknown> {
  try {
    const root = await fs.realpath(repoPath);
    const files = new Set<string>();
    const manifests: string[] = [];
    for await (const entry of glob.iterate('**/Cargo.toml', {
      // Cargo metadata must include targets the graph scanner omits (notably
      // src/bin). An omitted target can share a source file with another crate.
      cwd: root,
      nodir: true,
      follow: false,
      posix: true,
      dot: true,
      ignore: [
        '**/.git/**',
        '**/node_modules/**',
        '**/.gitnexus/**',
        '**/target/debug/**',
        '**/target/release/**',
        '**/target/incremental/**',
        '**/target/doc/**',
        '**/target/tmp/**',
        '**/target/.fingerprint/**',
        '**/target/CACHEDIR.TAG',
      ],
    })) {
      if (files.size >= MAX_FILES) return undefined;
      files.add(entry);
      manifests.push(entry);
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
    const read = async (file: string): Promise<string> => {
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
    };
    const contents = new Map<string, string>();
    const manifestData = new Map<string, Table>();
    const workspaceEditions = new Map<string, string>();
    for (const manifest of manifests) {
      const content = await read(manifest);
      contents.set(manifest, content);
      const data = parse(content);
      // A dependency alias can replace a std/core/alloc extern-prelude entry.
      // In that case the module walker cannot identify standard macros safely.
      const sections = [
        data,
        ...(table(data.target) ? Object.values(data.target).filter(table) : []),
      ];
      if (
        sections.some((section) =>
          ['dependencies', 'dev-dependencies', 'build-dependencies'].some(
            (kind) =>
              table(section[kind]) &&
              ['std', 'core', 'alloc'].some((name) => Object.hasOwn(section[kind], name)),
          ),
        )
      )
        return undefined;
      manifestData.set(manifest, data);
      if (
        table(data.workspace) &&
        table(data.workspace.package) &&
        typeof data.workspace.package.edition === 'string'
      ) {
        workspaceEditions.set(path.posix.dirname(manifest), data.workspace.package.edition);
      }
    }
    // Manifest discovery prunes artifacts, but explicit source paths and mod
    // declarations are authoritative candidates even beneath a `target` folder.
    // Probe only those literal paths; never crawl the artifact tree recursively.
    const discover = async (candidates: Iterable<string>): Promise<void> => {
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
    };
    for (const [manifest, data] of manifestData) {
      const explicit = [
        data.lib,
        ...['bin', 'test', 'bench', 'example'].flatMap((kind) =>
          Array.isArray(data[kind]) ? data[kind] : [],
        ),
      ];
      const paths = explicit
        .filter(table)
        .map((entry) => entry.path)
        .filter((value): value is string => typeof value === 'string');
      if (table(data.package) && typeof data.package.build === 'string')
        paths.push(data.package.build);
      await discover(paths.map((file) => path.posix.join(path.posix.dirname(manifest), file)));
    }
    const roots = new Set<string>();
    const relativeUseByTarget = new Map<string, boolean | null>();
    const targetsByManifest = new Map<string, readonly string[]>();
    for (const [manifest, content] of contents) {
      const targets = cargoTargetRoots(manifest, content, files, workspaceEditions);
      if (targets === undefined) return undefined;
      targetsByManifest.set(manifest, targets);
      const relative =
        cargoPackageEdition(manifest, manifestData.get(manifest)!, workspaceEditions) !== '2015';
      for (const target of targets) {
        roots.add(target);
        const previous = relativeUseByTarget.get(target);
        relativeUseByTarget.set(
          target,
          previous === undefined || previous === relative ? relative : null,
        );
      }
    }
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
      entries.set(moduleKey(location.file, location.module), location);
    };
    // A file may be reached conventionally AND through #[path]. Those have
    // different submodule bases, so cache and visit both contexts separately.
    const childrenByFile = new Map<string, NonNullable<ReturnType<typeof rustModuleFiles>>>();
    // Files whose module list may be incomplete; import topology treats a miss
    // below one as unknown, and the membership proofs require there be none.
    const opaqueFiles = new Set<string>();
    const externAliasesByTarget = new Map<string, Map<string, Set<string>>>();
    let visits = 0;
    for (const target of roots) {
      const pending = [{ file: target, ownsDirectory: true }];
      const visited = new Set<string>();
      while (pending.length > 0) {
        if (++visits > MAX_FILES) return undefined;
        const { file, ownsDirectory } = pending.pop()!;
        const key = `${file === target ? 'root' : ownsDirectory ? 'owned' : 'module'}:${file}`;
        if (visited.has(key)) continue;
        visited.add(key);
        let owners = targetsByFile.get(file);
        if (!owners) targetsByFile.set(file, (owners = new Set()));
        owners.add(target);
        const relative = relativeUseByTarget.get(target)!;
        const previous = relativeUseByFile.get(file);
        relativeUseByFile.set(
          file,
          previous === undefined || previous === relative ? relative : null,
        );
        let children = childrenByFile.get(key);
        if (!children) {
          const tree = parseSourceSafe(parser, await read(file));
          const missing = new Set<string>();
          const moduleLinks: RustModuleLink[] = [];
          const externAliases = new Map<string, Set<string>>();
          const walk = {
            isCrateRoot: file === target,
            moduleLinks,
            onUncertain: () => opaqueFiles.add(file),
            externAliases,
          };
          let result = rustModuleFiles(tree.rootNode, file, ownsDirectory, files, {
            ...walk,
            missingFiles: missing,
          });
          if (result === undefined && missing.size > 0) {
            await discover(missing);
            moduleLinks.length = 0;
            externAliases.clear();
            result = rustModuleFiles(tree.rootNode, file, ownsDirectory, files, walk);
          }
          if (result === undefined) return undefined;
          if (file === target) externAliasesByTarget.set(target, externAliases);
          publicUsesByFile.set(file, rustPublicUses(tree.rootNode));
          children = result;
          childrenByFile.set(key, children);
          for (const link of moduleLinks) {
            addLocation(moduleChildren, moduleKey(file, link.module), {
              file: link.file,
              module: link.inline ? link.module : '',
            });
            if (!link.inline) {
              addLocation(moduleParents, link.file, {
                file,
                module: link.module.split('::').slice(0, -1).join('::'),
              });
            }
          }
        }
        pending.push(...children);
      }
    }
    const rootImports = cargoRootImports(manifestData, targetsByManifest);
    // `extern crate X as Y;` at a target root: `Y` names what `X` names there
    // (`self` is the target's own crate), in the extern prelude and as an item
    // of the root module (`crate::Y::…`). A crate outside the workspace maps to
    // nothing, like that crate's own name.
    for (const [target, aliases] of externAliasesByTarget) {
      const imports = rootImports.get(target) ?? new Map<string, Set<string>>();
      rootImports.set(target, imports);
      const named = new Map(
        [...aliases].map(([alias, crates]) => [
          alias,
          [...crates].flatMap((crate) =>
            crate === 'self' ? [target] : [...(imports.get(crate) ?? [])],
          ),
        ]),
      );
      for (const [alias, files] of named) {
        if (files.length === 0) continue;
        imports.set(alias, new Set([...(imports.get(alias) ?? []), ...files]));
        for (const file of files) {
          addLocation(moduleChildren, moduleKey(target, alias), { file, module: '' });
        }
      }
    }
    return new RustCargoTargets(
      targetsByFile,
      rootImports,
      publicUsesByFile,
      relativeUseByFile,
      new Map([...moduleChildren].map(([key, entries]) => [key, [...entries.values()]])),
      new Map([...moduleParents].map(([key, entries]) => [key, [...entries.values()]])),
      opaqueFiles,
    );
  } catch {
    // I/O, parse or containment failure cannot establish target separation.
    return undefined;
  }
}
