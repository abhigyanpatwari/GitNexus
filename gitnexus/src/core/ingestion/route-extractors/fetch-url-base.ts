import { inSeries } from '../../../lib/utils.js';
import { tarjanScc } from '../cfg/reaching-defs-graph.js';
import { templateSubstitutionEnd } from './route-path.js';

/**
 * What the leading `${name}` of a URL template names. A base declared in the
 * same file is already read to its path; an imported one is resolved after
 * parsing, when every module's exports are known.
 */
export type FetchUrlBase = (
  | { kind: 'path'; path: string }
  | { kind: 'import'; specifier: string; importedName: string; writtenModules?: string[] }
) & { method?: string };

/** A module export whose value reads as a URL base that carries a path. */
export interface FetchUrlConstant {
  filePath: string;
  exportedNames: string[];
  path: string;
  /** A dependency may execute before this export acquires its recorded value. */
  afterLoad?: true;
}

/**
 * What stands for an interpolation in a path read from a template: a NUL, which a URL cannot
 * hold, so a literal `$` of the source is never mistaken for one.
 */
export const INTERPOLATION = '\0';

/** The segments a WHATWG URL parser removes: `.` and `..`, each dot written out or as `%2e`. */
const DOT_SEGMENTS = new Set(['.', '..', '%2e', '.%2e', '%2e.', '%2e%2e']);

/** Whether `form` reads as `piece`, in order, in the text between the first and last pieces. */
function holdsInOrder(form: string, pieces: readonly string[]): boolean {
  const first = pieces[0];
  const last = pieces.at(-1) ?? '';
  if (!form.startsWith(first) || !form.endsWith(last) || first.length + last.length > form.length)
    return false;
  const between = form.slice(first.length, form.length - last.length);
  let at = 0;
  for (const piece of pieces.slice(1, -1)) {
    const found = between.indexOf(piece, at);
    if (found < 0) return false;
    at = found + piece.length;
  }
  return true;
}

/**
 * Whether `segment`, in which each interpolation stands for any text, can be a dot segment. A
 * segment of interpolations alone names no dot, so it does not count.
 */
const canBeDotSegment = (segment: string): boolean =>
  segment.replaceAll(INTERPOLATION, '') !== '' &&
  [...DOT_SEGMENTS].some((form) => holdsInOrder(form, segment.split(INTERPOLATION)));

/**
 * Whether the path holds a dot segment, which the request resolves instead of sending, so the text
 * is not the path a route is matched on. The segments are those a URL parser cuts at `/`, `\`, `?`
 * and `#`; a name that merely starts with dots (`.well-known`, `..x`, `.café`) is not one. An
 * `INTERPOLATION` left by a `${…}` stands for any text, so a segment it could turn into a dot segment
 * counts.
 */
export function hasDotSegment(path: string): boolean {
  return path.split(/[/\\?#]/).some((segment) => {
    const lower = segment.toLowerCase();
    return lower.includes(INTERPOLATION) ? canBeDotSegment(lower) : DOT_SEGMENTS.has(lower);
  });
}
/**
 * Index of the `}` that closes the substitution a URL opens with at `start`, or -1 when it opens
 * with none or the text does not close it. The substitution is an expression, so
 * `templateSubstitutionEnd` delimits it by its syntax, never by the first brace: the object literal
 * of `${make({ a: 1 })}` and a brace in a comment inside the substitution end nothing.
 */
function leadingSubstitutionEnd(fetchURL: string, start: number): number {
  return fetchURL.startsWith('${', start) ? templateSubstitutionEnd(fetchURL, start + 1) : -1;
}

/**
 * The request URL with its leading `${name}` replaced by the base path, or
 * undefined when the URL does not open with one. Accepts the template with or
 * without its backticks, the two spellings the extractors record.
 */
export function withUrlBasePath(fetchURL: string, path: string): string | undefined {
  const start = fetchURL.startsWith('`') ? 1 : 0;
  const end = leadingSubstitutionEnd(fetchURL, start);
  if (end < 0 || fetchURL[end + 1] !== '/') return undefined;
  const rest = fetchURL.slice(end + 1);
  // `${API}/../admin` leaves the base: the spliced text is not the path requested. Text whose
  // substitutions cannot be delimited does not say which path it requests either.
  // The closing backtick of a template delimits it and is no part of the path.
  const pathname = writtenPath(start === 1 && rest.endsWith('`') ? rest.slice(0, -1) : rest);
  if (pathname === undefined || pathname.includes('//') || hasDotSegment(pathname))
    return undefined;
  return fetchURL.slice(0, start) + path + rest;
}

/**
 * The path the text of a URL template writes: what precedes its query or
 * fragment, with an `INTERPOLATION` for each `${…}`, or undefined when a substitution does not close or the text
 * holds an escape, which evaluates to another character than its own text. A
 * substitution is an expression, so `templateSubstitutionEnd` delimits it by its syntax: a brace
 * in a string, a nested template, a comment or a regular expression inside it ends nothing.
 */
function writtenPath(url: string): string | undefined {
  let out = '';
  let at = 0;
  while (at < url.length && url[at] !== '?' && url[at] !== '#') {
    // An escape is decoded when the template is evaluated: its text is not the path requested.
    if (url[at] === '\\' || url[at] === INTERPOLATION) return undefined;
    if (url[at] === '$' && url[at + 1] === '{') {
      at = templateSubstitutionEnd(url, at + 1);
      if (at < 0) return undefined;
      out += INTERPOLATION;
    } else out += url[at];
    at++;
  }
  return out;
}

/**
 * The name a request URL opens with, as written between the braces of its
 * leading `${…}`. Undefined when the URL does not open with a substitution.
 */
export function urlBaseLabel(fetchURL: string): string | undefined {
  const start = fetchURL.startsWith('`') ? 1 : 0;
  const end = leadingSubstitutionEnd(fetchURL, start);
  return end < 0
    ? undefined
    : fetchURL
        .slice(start + 2, end)
        .trim()
        .replaceAll('%', '%25')
        .replaceAll('|', '%7C');
}

/**
 * Replace each imported base by the path its declaring module exports, so the
 * routes phase reads one shape. A base that resolves to no single exported
 * path is dropped: the call then links as written.
 */
export function resolveFetchUrlBases<T extends { filePath: string; urlBase?: FetchUrlBase }>(
  calls: readonly T[],
  constants: readonly FetchUrlConstant[],
  resolveImport: (
    fromFile: string,
    specifier: string,
    importedName: string,
  ) => { filePath: string; importedName: string } | undefined,
): T[] {
  if (!calls.some((call) => call.urlBase?.kind === 'import')) return calls as T[];
  // Two declarations of one export name cannot both be the base.
  const paths = new Map<string, string | null>();
  for (const constant of constants)
    for (const name of constant.exportedNames) {
      const key = `${constant.filePath}\0${name}`;
      const existing = paths.get(key);
      paths.set(key, existing === undefined || existing === constant.path ? constant.path : null);
    }
  // One import statement serves every call of its file.
  const resolved = new Map<string, string | undefined>();
  const pathOf = (filePath: string, specifier: string, importedName: string) => {
    const key = `${filePath}\0${specifier}\0${importedName}`;
    if (resolved.has(key)) return resolved.get(key);
    const target = paths.size > 0 ? resolveImport(filePath, specifier, importedName) : undefined;
    const path = target
      ? (paths.get(`${target.filePath}\0${target.importedName}`) ?? undefined)
      : undefined;
    resolved.set(key, path);
    return path;
  };
  return calls.map((call) => {
    if (call.urlBase?.kind !== 'import') return call;
    const base = call.urlBase;
    const target = base.writtenModules?.length
      ? resolveImport(call.filePath, base.specifier, base.importedName)
      : undefined;
    const overwritten =
      target &&
      base.writtenModules?.some(
        (specifier) =>
          resolveImport(call.filePath, specifier, base.importedName)?.filePath === target.filePath,
      );
    const path = overwritten ? undefined : pathOf(call.filePath, base.specifier, base.importedName);
    const resolved = { ...call };
    if (path === undefined) delete resolved.urlBase;
    else
      resolved.urlBase = {
        kind: 'path',
        path,
        ...(call.urlBase.method ? { method: call.urlBase.method } : {}),
      };
    return resolved;
  });
}

/** Exporting a value after a synchronous dependency load is safe unless that
 * load can re-enter this module and expose its earlier value. Only read the
 * dependency subgraph reachable before a candidate export is initialized. */
export async function reentrantExports(
  files: ReadonlySet<string>,
  targets: (file: string, specifier: string) => readonly string[],
  read: (paths: ReadonlySet<string>) => Promise<ReadonlyMap<string, readonly string[]>>,
): Promise<Set<string>> {
  const dependencies = new Map<string, Set<string> | undefined>();
  let frontier = files;
  // Each level is the dependencies the previous one revealed, so levels read one
  // after another. `inSeries` pulls the next level only after the step ends.
  function* levels(): Generator<ReadonlySet<string>> {
    while (frontier.size > 0) yield frontier;
  }
  await inSeries(levels(), async (level) => {
    const parsed = await read(level);
    const next = new Set<string>();
    for (const path of level) {
      const deps = moduleLoadTargets(parsed.get(path), (name) => targets(path, name));
      dependencies.set(path, deps);
      for (const dep of deps ?? []) if (!level.has(dep) && !dependencies.has(dep)) next.add(dep);
    }
    frontier = next;
  });
  return unsettledExports(files, dependencies);
}

/** A missing target leaves the set of possible synchronous loads open. */
function moduleLoadTargets(
  loads: readonly string[] | undefined,
  targets: (name: string) => readonly string[],
): Set<string> | undefined {
  if (!loads) return undefined;
  const deps = new Set<string>();
  for (const name of loads) {
    const resolved = targets(name);
    if (!resolved.length) return undefined;
    for (const target of resolved) deps.add(target);
  }
  return deps;
}

function unsettledExports(
  files: ReadonlySet<string>,
  dependencies: ReadonlyMap<string, ReadonlySet<string> | undefined>,
): Set<string> {
  // Every reachable module is visited once, even when many exports share a barrel.
  const paths = [...dependencies.keys()];
  const ids = new Map(paths.map((path, index) => [path, index]));
  const edges = paths.map((path) =>
    [...(dependencies.get(path) ?? [])].map((target) => ids.get(target)!),
  );
  const { sccOf, sccMembers } = tarjanScc(edges);
  const incomplete = new Set<number>();
  const unsettled = new Set<string>();
  // Components are returned with dependencies first. Incomplete evidence propagates upstream.
  for (const [component, members] of sccMembers.entries()) {
    if (
      members.some(
        (id) =>
          !dependencies.get(paths[id]) || edges[id].some((target) => incomplete.has(sccOf[target])),
      )
    )
      incomplete.add(component);
    for (const id of members) {
      if (
        files.has(paths[id]) &&
        (incomplete.has(component) || members.length > 1 || edges[id].includes(id))
      )
        unsettled.add(paths[id]);
    }
  }
  return unsettled;
}
