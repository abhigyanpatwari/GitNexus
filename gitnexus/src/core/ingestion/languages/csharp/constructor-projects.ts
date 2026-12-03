import fs from 'node:fs/promises';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import type { CSharpProjectConfig } from '../../language-config.js';

export interface CsharpConstructorProjects {
  /** Repository-relative .csproj path for an unambiguous source compilation. */
  owner(filePath: string): string | undefined;
  /** Referenced projects exposed under this compiler reference alias, excluding the compiling project. */
  references(owner: string, alias: string): ReadonlySet<string>;
}

type XmlItem = Record<string, unknown>;
interface ProjectReference {
  target: string;
  aliases: readonly string[];
  exported: boolean;
}

interface ProjectManifest {
  /** Default SDK membership and literal Compile-item edits, in MSBuild declaration order. */
  defaults?: boolean;
  files: Map<string, boolean | undefined>;
  references: ProjectReference[];
  transitive: boolean;
  resolved: Map<string, ReadonlySet<string>>;
}

const noProjects: ReadonlySet<string> = new Set();
const arrays = new Set([
  'Project.ItemGroup',
  'Project.PropertyGroup',
  'Project.ItemGroup.ProjectReference',
  'Project.ItemGroup.Compile',
]);
const xml = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@',
  parseTagValue: false,
  processEntities: false,
  removeNSPrefix: true,
  isArray: (_name, xmlPath) => typeof xmlPath === 'string' && arrays.has(xmlPath),
});

function items(array: unknown): XmlItem[] {
  return Array.isArray(array)
    ? array.filter((item): item is XmlItem => typeof item === 'object' && item !== null)
    : [];
}

function repoPath(root: string, filePath: string): string {
  const slash = filePath.replaceAll('\\', '/');
  const relative = path.isAbsolute(slash)
    ? path.relative(root, slash).replaceAll('\\', '/')
    : slash;
  const normalized = path.posix.normalize(relative);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Missing metadata uses MSBuild defaults. Conditional or computed metadata has no literal value. */
function literal(item: XmlItem, name: string): string | undefined {
  const value = item[name] ?? item['@' + name] ?? '';
  return typeof value === 'string' && !/[$@%]\(/.test(value) ? value.trim() : undefined;
}

function itemPath(root: string, project: string, value: string): string {
  return repoPath(
    root,
    path.resolve(root, path.dirname(project), value.trim().replaceAll('\\', '/')),
  );
}

function defaultCompileItems(properties: XmlItem[]): boolean | undefined {
  const values = ['EnableDefaultItems', 'EnableDefaultCompileItems'].map((name) => {
    let enabled: boolean | undefined = true;
    for (const group of properties) {
      if (!(name in group)) continue;
      const value = literal(group, name)?.toLowerCase();
      enabled =
        !('@Condition' in group) && (value === 'true' || value === 'false')
          ? value === 'true'
          : undefined;
    }
    return enabled;
  });
  return values.includes(false) ? false : values.includes(undefined) ? undefined : true;
}

function readCompileItems(
  root: string,
  project: string,
  manifest: ProjectManifest,
  groups: XmlItem[],
) {
  for (const group of groups) {
    for (const item of items(group.Compile)) {
      const included = '@Include' in item;
      if (!included && !('@Remove' in item)) continue; // Update changes metadata only.
      const source = literal(item, included ? 'Include' : 'Remove');
      if (!source || /[*?]/.test(source)) {
        // A computed pattern can affect earlier items as well as default membership.
        manifest.defaults = undefined;
        for (const file of manifest.files.keys()) manifest.files.set(file, undefined);
        continue;
      }
      const conditional = '@Condition' in group || '@Condition' in item || '@Exclude' in item;
      for (const value of source.split(';').filter((value) => value.trim())) {
        manifest.files.set(itemPath(root, project, value), conditional ? undefined : included);
      }
    }
  }
}

async function readManifest(root: string, project: string): Promise<ProjectManifest> {
  const manifest: ProjectManifest = {
    files: new Map(),
    references: [],
    transitive: false,
    resolved: new Map(),
  };
  try {
    const file = path.join(root, project);
    if ((await fs.stat(file)).size > 4 * 1024 * 1024) return manifest;
    // eslint-disable-next-line gitnexus/require-safe-parse -- This parser reads MSBuild XML.
    const parsed = xml.parse(await fs.readFile(file, 'utf8'), true).Project;
    const groups = items(parsed?.ItemGroup);
    const properties = items(parsed?.PropertyGroup);
    manifest.defaults = defaultCompileItems(properties);
    readCompileItems(root, project, manifest, groups);
    // An Update/Remove or item-definition default can change the aliases of an earlier Include.
    const redefinesItems = groups.some((group) =>
      items(group.ProjectReference).some((item) => '@Update' in item || '@Remove' in item),
    );
    if (parsed?.ItemDefinitionGroup || redefinesItems) return manifest;
    const sdk =
      typeof parsed?.['@Sdk'] === 'string' &&
      parsed['@Sdk']
        .split(';')
        .some((name: string) => /^Microsoft\.NET\.Sdk(?:\.|\/|$)/i.test(name));
    manifest.transitive =
      sdk &&
      properties.every(
        (group) =>
          !('DisableTransitiveProjectReferences' in group) ||
          literal(group, 'DisableTransitiveProjectReferences')?.toLowerCase() === 'false',
      );
    for (const group of groups) {
      if ('@Condition' in group) continue;
      for (const item of items(group.ProjectReference)) {
        const include = literal(item, 'Include');
        const aliases = literal(item, 'Aliases');
        const output = literal(item, 'ReferenceOutputAssembly')?.toLowerCase();
        if (
          '@Condition' in item ||
          !include ||
          /[*?]/.test(include) ||
          aliases === undefined ||
          (output !== '' && output !== 'true') ||
          literal(item, 'ExcludeAssets') !== '' ||
          literal(item, 'IncludeAssets') !== '' ||
          literal(item, 'Exclude') !== ''
        )
          continue;
        const names = aliases === '' ? ['global'] : aliases.split(',').map((name) => name.trim());
        if (names.some((name) => !/^[_\p{ID_Start}][_\p{ID_Continue}]*$/u.test(name))) continue;
        const privateAssets = literal(item, 'PrivateAssets')?.toLowerCase();
        const exported = sdk && (privateAssets === '' || privateAssets === 'none');
        for (const includePath of include.split(';')) {
          if (!includePath.trim()) continue;
          const target = itemPath(root, project, includePath);
          manifest.references.push({ target, aliases: names, exported });
        }
      }
    }
  } catch {
    manifest.defaults = undefined;
    manifest.files.clear();
    manifest.references.length = 0;
  }
  return manifest;
}

/** Read only manifest directories found by the shared project/namespace scan. */
export async function loadCsharpConstructorProjects(
  root: string,
  configs: readonly CSharpProjectConfig[],
): Promise<CsharpConstructorProjects | undefined> {
  if (configs.length === 0) return undefined;
  const directories = new Map<string, string[]>();
  const manifests = new Map<string, ProjectManifest>();
  for (const { projectDir } of configs) {
    const dir = repoPath(root, projectDir);
    if (directories.has(dir)) continue;
    const entries = await fs.readdir(path.join(root, dir), { withFileTypes: true }).catch(() => []);
    const projects = entries
      .filter((entry) => entry.isFile() && entry.name.endsWith('.csproj'))
      .map((entry) => repoPath(root, path.posix.join(dir, entry.name)));
    directories.set(dir, projects);
    for (const project of projects) manifests.set(project, await readManifest(root, project));
  }

  const linked = new Map<string, Set<string>>();
  for (const [owner, manifest] of manifests) {
    manifest.references = manifest.references.filter(
      (ref) => ref.target !== owner && manifests.has(ref.target),
    );
    for (const [file, included] of manifest.files) {
      if (included === false) continue;
      let owners = linked.get(file);
      if (!owners) linked.set(file, (owners = new Set()));
      owners.add(owner);
    }
  }
  return {
    owner(filePath) {
      const file = repoPath(root, filePath);
      if (file === '..' || file.startsWith('../')) return undefined;
      let dir = path.posix.dirname(file);
      while (!directories.has(dir) && dir !== '.') dir = path.posix.dirname(dir);
      const candidates = new Set([...(directories.get(dir) ?? []), ...(linked.get(file) ?? [])]);
      let selected: string | undefined;
      for (const project of candidates) {
        const manifest = manifests.get(project);
        if (!manifest) return undefined;
        const included = manifest.files.has(file) ? manifest.files.get(file) : manifest.defaults;
        if (included === false) continue;
        if (included === undefined || selected !== undefined) return undefined;
        selected = project;
      }
      return selected;
    },
    references(owner, alias) {
      const project = manifests.get(owner);
      if (!project) return noProjects;

      const cached = project.resolved.get(alias);
      if (cached) return cached;
      const result = new Set(
        project.references.filter((ref) => ref.aliases.includes(alias)).map((ref) => ref.target),
      );
      if (alias === 'global' && project.transitive) {
        // SDK transitive references get the global alias even across aliased edges.
        // An explicit direct reference keeps its own aliases if reached again transitively.
        const direct = new Set(project.references.map((ref) => ref.target));
        const pending = new Set(direct);
        for (const target of pending) {
          for (const ref of manifests.get(target)?.references ?? []) {
            if (!ref.exported || ref.target === owner) continue;
            if (!direct.has(ref.target)) result.add(ref.target);
            pending.add(ref.target);
          }
        }
      }
      project.resolved.set(alias, result);
      return result;
    },
  };
}
