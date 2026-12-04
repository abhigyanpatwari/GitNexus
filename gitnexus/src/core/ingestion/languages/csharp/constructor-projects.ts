import fs from 'node:fs/promises';
import path from 'node:path';
import { XMLParser } from 'fast-xml-parser';
import type { CSharpProjectConfig } from '../../language-config.js';
import { mapConcurrent } from '../../../../lib/utils.js';

export interface CsharpConstructorProjects {
  /**
   * Repository-relative .csproj paths whose compilations certainly contain this file. A file is
   * compiled once per project that includes it, so the list is sorted by path; it is empty when no
   * project compiles it.
   * Undefined when a candidate project's membership cannot be established from its manifest.
   */
  owners(filePath: string): readonly string[] | undefined;
  /** True when some project's source set cannot be read from its manifest, so any file may belong to it. */
  readonly opaque: boolean;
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
  /** Default SDK membership of files below the project directory. */
  defaults?: boolean;
  /** Literal `Compile Remove` patterns that apply to default membership. */
  removed: RegExp[];
  /** Literal Compile-item edits, in MSBuild declaration order. */
  files: Map<string, boolean | undefined>;
  references: ProjectReference[];
  transitive: boolean;
  resolved: Map<string, ReadonlySet<string>>;
}

const noProjects: ReadonlySet<string> = new Set();
const noOwners: readonly string[] = [];
const READ_CONCURRENCY = 32;
const computedValue = /[$@%]\(/;
const globCharacters = /[*?]/;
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
  trimValues: false, // MSBuild compares a property value untrimmed.
  removeNSPrefix: true,
  isArray: (_name, xmlPath) => typeof xmlPath === 'string' && arrays.has(xmlPath),
});

function emptyManifest(): ProjectManifest {
  return { files: new Map(), removed: [], references: [], transitive: false, resolved: new Map() };
}

function items(array: unknown): XmlItem[] {
  return Array.isArray(array)
    ? array.filter((item): item is XmlItem => typeof item === 'object' && item !== null)
    : [];
}

/** Repository-relative, slash-separated, and lowercased where the file system ignores case. */
export function repoPath(
  root: string,
  filePath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const flavor = platform === 'win32' ? path.win32 : path.posix;
  const slash = filePath.replaceAll('\\', '/');
  const relative = flavor.isAbsolute(slash)
    ? flavor.relative(root, slash).replaceAll('\\', '/')
    : slash;
  const normalized = path.posix.normalize(relative);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/** Missing metadata uses MSBuild defaults. Conditional or computed metadata has no literal value. */
function literal(item: XmlItem, name: string): string | undefined {
  const value = item[name] ?? item['@' + name] ?? '';
  return typeof value === 'string' && !computedValue.test(value) ? value.trim() : undefined;
}

function itemPath(root: string, project: string, value: string): string {
  return repoPath(
    root,
    path.resolve(root, path.dirname(project), value.trim().replaceAll('\\', '/')),
  );
}

function hasCondition(group: XmlItem, element: unknown): boolean {
  return (
    '@Condition' in group ||
    (typeof element === 'object' && element !== null && '@Condition' in element)
  );
}

function propertyText(element: unknown): string | undefined {
  const text =
    typeof element === 'object' && element !== null ? (element as XmlItem)['#text'] : element;
  return typeof text === 'string' && !computedValue.test(text) ? text.toLowerCase() : undefined;
}

/**
 * MSBuild evaluates property assignments in order, so the last one wins. A conditional assignment
 * may or may not run, so the earlier values stay possible; a computed one is unknown (undefined).
 */
function propertyValues(properties: XmlItem[], name: string): Set<string | undefined> {
  let values = new Set<string | undefined>(['']);
  for (const group of properties) {
    if (!(name in group)) continue;
    for (const element of [group[name]].flat()) {
      const assigned = propertyText(element);
      values = new Set(hasCondition(group, element) ? [...values, assigned] : [assigned]);
    }
  }
  return values;
}

/** The answer every possible value gives; undefined when they disagree or one is unknown. */
function agreed(
  values: ReadonlySet<string | undefined>,
  test: (value: string) => boolean,
): boolean | undefined {
  const answers = new Set([...values].map((value) => value !== undefined && test(value)));
  return answers.size === 1 && !values.has(undefined) ? [...answers][0] : undefined;
}

/** The SDK defaults a blank property to `true`, then compares the untrimmed value with `true`. */
function propertyFlag(properties: XmlItem[], name: string): boolean | undefined {
  return agreed(
    propertyValues(properties, name),
    (value) => value.trim() === '' || value === 'true',
  );
}

function defaultCompileItems(properties: XmlItem[]): boolean | undefined {
  const items = propertyFlag(properties, 'EnableDefaultItems');
  const compile = propertyFlag(properties, 'EnableDefaultCompileItems');
  if (items === false || compile === false) return false;
  return items === undefined || compile === undefined ? undefined : true;
}

/** A project without an SDK has no default globs; its Compile items are the whole source set. */
function usesSdk(project: XmlItem): boolean {
  return '@Sdk' in project || sdkNames(project).length > 0;
}

/** The SDK may be named by the Sdk attribute, a child `<Sdk Name=…>`, or `<Import Sdk=…>`. */
function sdkNames(project: XmlItem): string[] {
  const names: string[] = [];
  const attribute = project['@Sdk'];
  if (typeof attribute === 'string') names.push(...attribute.split(';'));
  for (const entry of [project.Sdk, project.Import].flat()) {
    if (typeof entry !== 'object' || entry === null) continue;
    const named = (entry as XmlItem)['@Name'] ?? (entry as XmlItem)['@Sdk'];
    if (typeof named === 'string') names.push(...named.split(';'));
  }
  return names;
}

function isMicrosoftSdk(project: XmlItem): boolean {
  return sdkNames(project).some((name) => /^Microsoft\.NET\.Sdk(?:\.|\/|$)/i.test(name.trim()));
}

function segmentSource(segment: string): string {
  return segment
    .replaceAll(/[$()+.[\\\]^{|}]/g, String.raw`\$&`)
    .replaceAll('*', '[^/]*')
    .replaceAll('?', '[^/]');
}

/**
 * MSBuild globs are case-insensitive and relative to the project directory. `**` is only a
 * recursive wildcard as a whole path segment; any other form is left unknown.
 */
function removalPattern(project: string, value: string): RegExp | undefined {
  const spec = path.posix.normalize(value.trim().replaceAll('\\', '/'));
  const segments = spec.split('/');
  const unsupported =
    spec.startsWith('../') ||
    path.posix.isAbsolute(spec) ||
    segments.includes('') ||
    segments.some((segment) => segment.includes('**') && segment !== '**');
  if (unsupported) return undefined;
  const directory = path.posix.dirname(project);
  let source = directory === '.' ? '' : segmentSource(directory) + '/';
  segments.forEach((segment, index) => {
    const last = index === segments.length - 1;
    if (segment === '**') source += last ? '.*' : '(?:.*/)?';
    else source += segmentSource(segment) + (last ? '' : '/');
  });
  return new RegExp(`^${source}$`, 'i');
}

/** A computed pattern can affect earlier items as well as default membership. */
function forgetMembership(manifest: ProjectManifest): void {
  manifest.defaults = undefined;
  for (const file of manifest.files.keys()) manifest.files.set(file, undefined);
}

function removeMatching(manifest: ProjectManifest, pattern: RegExp): void {
  manifest.removed.push(pattern);
  for (const file of manifest.files.keys()) if (pattern.test(file)) manifest.files.set(file, false);
}

function applyCompileValue(
  root: string,
  project: string,
  manifest: ProjectManifest,
  value: string,
  edit: { included: boolean; conditional: boolean },
): void {
  if (!globCharacters.test(value)) {
    const file = itemPath(root, project, value);
    // An Include names exactly this file. MSBuild matches a Remove without regard to case, so it
    // also drops a sibling that differs only by case.
    if (edit.included || edit.conditional)
      manifest.files.set(file, edit.conditional ? undefined : true);
    else removeMatching(manifest, new RegExp(`^${segmentSource(file)}$`, 'i'));
    return;
  }
  const pattern = edit.included || edit.conditional ? undefined : removalPattern(project, value);
  if (pattern) removeMatching(manifest, pattern);
  else forgetMembership(manifest);
}

function readCompileItem(
  root: string,
  project: string,
  manifest: ProjectManifest,
  item: XmlItem,
  conditionalGroup: boolean,
): void {
  const included = '@Include' in item;
  if (!included && !('@Remove' in item)) return; // Update changes metadata only.
  const source = literal(item, included ? 'Include' : 'Remove');
  if (!source) return forgetMembership(manifest);
  const conditional = conditionalGroup || '@Condition' in item || '@Exclude' in item;
  for (const value of source.split(';').filter((value) => value.trim())) {
    applyCompileValue(root, project, manifest, value, { included, conditional });
  }
}

function readCompileItems(
  root: string,
  project: string,
  manifest: ProjectManifest,
  groups: XmlItem[],
): void {
  for (const group of groups) {
    for (const item of items(group.Compile)) {
      readCompileItem(root, project, manifest, item, '@Condition' in group);
    }
  }
}

const aliasName = /^[_\p{ID_Start}][_\p{ID_Continue}]*$/u;

function referenceAliases(item: XmlItem): string[] | undefined {
  const aliases = literal(item, 'Aliases');
  if (aliases === undefined) return undefined;
  const names = aliases === '' ? ['global'] : aliases.split(',').map((name) => name.trim());
  return names.every((name) => aliasName.test(name)) ? names : undefined;
}

/** Only an unconditional reference that contributes its assembly under literal metadata is modeled. */
function isPlainReference(item: XmlItem, include: string | undefined): include is string {
  const output = literal(item, 'ReferenceOutputAssembly')?.toLowerCase();
  return (
    !('@Condition' in item) &&
    !!include &&
    !globCharacters.test(include) &&
    (output === '' || output === 'true') &&
    ['ExcludeAssets', 'IncludeAssets', 'Exclude'].every((name) => literal(item, name) === '')
  );
}

function readReference(
  root: string,
  project: string,
  item: XmlItem,
  sdk: boolean,
): ProjectReference[] {
  const include = literal(item, 'Include');
  const aliases = isPlainReference(item, include) ? referenceAliases(item) : undefined;
  if (!aliases || !include) return [];
  const privateAssets = literal(item, 'PrivateAssets')?.toLowerCase();
  const exported = sdk && (privateAssets === '' || privateAssets === 'none');
  return include
    .split(';')
    .filter((includePath) => includePath.trim())
    .map((includePath) => ({ target: itemPath(root, project, includePath), aliases, exported }));
}

function readReferences(
  root: string,
  project: string,
  groups: XmlItem[],
  sdk: boolean,
): ProjectReference[] {
  return groups
    .filter((group) => !('@Condition' in group))
    .flatMap((group) => items(group.ProjectReference))
    .flatMap((item) => readReference(root, project, item, sdk));
}

function fillManifest(root: string, project: string, manifest: ProjectManifest, parsed: XmlItem) {
  const groups = items(parsed.ItemGroup);
  const properties = items(parsed.PropertyGroup);
  manifest.defaults = usesSdk(parsed) ? defaultCompileItems(properties) : false;
  readCompileItems(root, project, manifest, groups);
  // An Update/Remove or item-definition default can change the aliases of an earlier Include.
  const redefinesItems = groups.some((group) =>
    items(group.ProjectReference).some((item) => '@Update' in item || '@Remove' in item),
  );
  if (parsed.ItemDefinitionGroup || redefinesItems) return;
  const sdk = isMicrosoftSdk(parsed);
  // Transitive flow is on unless the last applicable assignment is `true`; restore trims it.
  const disabled = agreed(
    propertyValues(properties, 'DisableTransitiveProjectReferences'),
    (value) => value.trim() === 'true',
  );
  manifest.transitive = sdk && disabled === false;
  manifest.references = readReferences(root, project, groups, sdk);
}

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;

/** The manifest's text, or undefined when it is too large. One handle, so the size checked is the size read. */
async function readManifestText(file: string): Promise<string | undefined> {
  const handle = await fs.open(file, 'r');
  try {
    if ((await handle.stat()).size > MAX_MANIFEST_BYTES) return undefined;
    return await handle.readFile('utf8');
  } finally {
    await handle.close();
  }
}

async function readManifest(root: string, project: string): Promise<ProjectManifest> {
  const manifest = emptyManifest();
  try {
    const text = await readManifestText(path.join(root, project));
    if (text === undefined) return manifest;
    // eslint-disable-next-line gitnexus/require-safe-parse -- This parser reads MSBuild XML.
    const parsed = xml.parse(text, true).Project;
    if (typeof parsed === 'object' && parsed !== null)
      fillManifest(root, project, manifest, parsed);
    else manifest.defaults = undefined;
  } catch {
    manifest.defaults = undefined;
    manifest.files.clear();
    manifest.removed.length = 0;
    manifest.references.length = 0;
  }
  return manifest;
}

async function projectsIn(root: string, dir: string): Promise<string[]> {
  const entries = await fs.readdir(path.join(root, dir), { withFileTypes: true }).catch(() => []);
  return entries
    .filter((entry) => entry.isFile() && entry.name.endsWith('.csproj'))
    .map((entry) => repoPath(root, path.posix.join(dir, entry.name)));
}

/** Read only manifest directories found by the shared project/namespace scan, in bounded waves. */
async function readProjects(root: string, configs: readonly CSharpProjectConfig[]) {
  const dirs = [...new Set(configs.map(({ projectDir }) => repoPath(root, projectDir)))];
  const listings = await mapConcurrent(dirs, (dir) => projectsIn(root, dir), {
    concurrency: READ_CONCURRENCY,
  });
  const directories = new Map(dirs.map((dir, index) => [dir, listings[index] ?? []]));
  const names = [...new Set([...directories.values()].flat())];
  const read = await mapConcurrent(names, (name) => readManifest(root, name), {
    concurrency: READ_CONCURRENCY,
  });
  const manifests = new Map(names.map((name, index) => [name, read[index] ?? emptyManifest()]));
  return { directories, manifests };
}

/** Files that a project compiles by an explicit literal Compile item, keyed by file. */
function linkFiles(manifests: Map<string, ProjectManifest>): Map<string, Set<string>> {
  const linked = new Map<string, Set<string>>();
  for (const [owner, manifest] of manifests) {
    manifest.references = manifest.references.filter(
      (ref) => ref.target !== owner && manifests.has(ref.target),
    );
    for (const [file, included] of manifest.files) {
      if (included === false) continue;
      const owners = linked.get(file) ?? new Set<string>();
      linked.set(file, owners.add(owner));
    }
  }
  return linked;
}

/** Included, excluded, or unknown (undefined) for one project. */
function membership(manifest: ProjectManifest | undefined, file: string): boolean | undefined {
  if (!manifest) return undefined;
  if (manifest.files.has(file)) return manifest.files.get(file);
  return manifest.defaults && manifest.removed.some((pattern) => pattern.test(file))
    ? false
    : manifest.defaults;
}

/** SDK default globs reach every descendant directory, so each ancestor project is a candidate. */
function candidateProjects(
  file: string,
  directories: Map<string, string[]>,
  linked: Map<string, Set<string>>,
): Set<string> {
  const candidates = new Set<string>();
  let dir = path.posix.dirname(file);
  for (;;) {
    for (const project of directories.get(dir) ?? []) candidates.add(project);
    if (dir === '.') break;
    dir = path.posix.dirname(dir);
  }
  for (const project of linked.get(file) ?? []) candidates.add(project);
  return candidates;
}

/** Every project that certainly compiles the file; undefined when a candidate's membership is unknown. */
function compilingProjects(
  file: string,
  manifests: Map<string, ProjectManifest>,
  directories: Map<string, string[]>,
  linked: Map<string, Set<string>>,
): readonly string[] | undefined {
  const found: string[] = [];
  for (const project of candidateProjects(file, directories, linked)) {
    const included = membership(manifests.get(project), file);
    if (included === undefined) return undefined;
    if (included) found.push(project);
  }
  return found.sort((a, b) => Number(a > b) - Number(a < b));
}

/** SDK transitive references get the global alias even across aliased edges. */
function transitiveTargets(
  manifests: Map<string, ProjectManifest>,
  owner: string,
  project: ProjectManifest,
): Set<string> {
  // An explicit direct reference keeps its own aliases if reached again transitively.
  const direct = new Set(project.references.map((ref) => ref.target));
  const pending = new Set(direct);
  const found = new Set<string>();
  for (const target of pending) {
    for (const ref of manifests.get(target)?.references ?? []) {
      if (!ref.exported || ref.target === owner) continue;
      if (!direct.has(ref.target)) found.add(ref.target);
      pending.add(ref.target);
    }
  }
  return found;
}

export async function loadCsharpConstructorProjects(
  root: string,
  configs: readonly CSharpProjectConfig[],
): Promise<CsharpConstructorProjects | undefined> {
  if (configs.length === 0) return undefined;
  const { directories, manifests } = await readProjects(root, configs);
  const linked = linkFiles(manifests);
  const owned = new Map<string, readonly string[] | undefined>();
  return {
    opaque: [...manifests.values()].some((manifest) => manifest.defaults === undefined),
    owners(filePath) {
      const file = repoPath(root, filePath);
      if (file === '..' || file.startsWith('../')) return noOwners;
      if (!owned.has(file))
        owned.set(file, compilingProjects(file, manifests, directories, linked));
      return owned.get(file);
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
        for (const target of transitiveTargets(manifests, owner, project)) result.add(target);
      }
      project.resolved.set(alias, result);
      return result;
    },
  };
}
