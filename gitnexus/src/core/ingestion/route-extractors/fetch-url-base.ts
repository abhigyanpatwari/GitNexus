/**
 * The path a URL base constant holds.
 *
 * A consumer writes `` fetch(`${API_BASE}/users`) `` and declares the base once:
 * `const API_BASE = '/api'`, `process.env.API_URL || '/api'`,
 * `'http://localhost:3001/api'`. `stripLeadingTemplatePrefix` reads the leading
 * `${…}` as an origin and keeps `/users`, which is right when the base is a
 * host and loses the route when the base carries a path. This module reads
 * that path from the provider's existing AST, so the caller can match
 * `/api/users` beside the URL as written. No source code is evaluated.
 */
import type Parser from 'tree-sitter';
import { TRANSPARENT_EXPRESSION_TYPES, transparentInner } from './lexical-bindings.js';

type Node = Parser.SyntaxNode;

/**
 * What the leading `${name}` of a URL template names. A base declared in the
 * same file is already read to its path; an imported one is resolved after
 * parsing, when every module's exports are known.
 */
export type FetchUrlBase =
  | { kind: 'path'; path: string }
  | { kind: 'import'; specifier: string; importedName: string };

/** A module export whose value reads as a URL base that carries a path. */
export interface FetchUrlConstant {
  filePath: string;
  exportedNames: string[];
  path: string;
}

/**
 * Stands for a part whose value is not static (`location.origin`, a call, an
 * environment read). At the start of a value it is taken for an origin, by the
 * same convention as the leading `${…}` of a request URL; anywhere else it is
 * not a path character, and the value is declined.
 */
const NOT_STATIC = '\0';
/**
 * Plain segments only. The path is spliced into a template, so it must not
 * read as one; an escape, a query string or an empty segment (`//host`) is not
 * a plain segment either.
 */
const BASE_PATH = /^(?:\/[\w.~@%-]+)+$/;
/** `scheme://host[:port]` or `//host[:port]`, capturing the host. */
const ABSOLUTE = /^(?:[a-z][a-z0-9+.-]*:)?\/\/(\[[^\]/?#]*\]|[^/?#:]*)(?::\d*)?(?=[/?#]|$)/i;
/** Hosts that name this machine, where a development default points at the repository's own server. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]']);
/** Where a run that nobody configured holds no value. */
const ENVIRONMENTS: ReadonlySet<string> = new Set(['process.env', 'import.meta.env']);

function transparent(node: Node | null | undefined): Node | null {
  let current = node;
  while (current && TRANSPARENT_EXPRESSION_TYPES.has(current.type))
    current = transparentInner(current);
  return current ?? null;
}

/** `value` without the slashes that end it. */
function withoutTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end--;
  return value.slice(0, end);
}

/**
 * Whether an expression is unset unless a deployment sets it: an environment
 * read (`process.env.API_URL`, `import.meta.env.VITE_API`), or a `||` / `??`
 * chain of them. Only there is the right side of `||` the value the repository
 * itself declares. A member of one of its objects (`config.api`), a call or a
 * parameter may hold another path.
 */
function unsetByDefault(expression: Node | null): boolean {
  // An explicit stack: generated `a ?? b ?? …` chains can be thousands deep.
  const pending = [expression];
  while (pending.length > 0) {
    const node = transparent(pending.pop());
    if (node?.type === 'binary_expression') {
      const operator = node.childForFieldName('operator')?.text;
      if (operator !== '||' && operator !== '??') return false;
      pending.push(node.childForFieldName('left'), node.childForFieldName('right'));
    } else if (node?.type === 'member_expression' || node?.type === 'subscript_expression') {
      const object = transparent(node.childForFieldName('object'));
      if (!object || !ENVIRONMENTS.has(object.text)) return false;
    } else return false;
  }
  return true;
}

/**
 * What a name inside a base value is bound to: a stable binding with its
 * initializer, which is followed; `opaque` for a binding that holds a string
 * this file does not show (an import, a binding assigned again), which
 * declines the value; undefined for a name that is not static (a parameter, a
 * global, a declaration without a value).
 */
export type UrlBaseBinding = { id: string; value: Node } | 'opaque' | undefined;

/** The path of a base value, or undefined when it adds none or is not a plain path. */
function pathOfBase(value: string): string | undefined {
  let rest: string;
  if (value.startsWith(NOT_STATIC)) {
    // `${host}${port}/api`: every leading part that is not static is the origin.
    rest = value.replace(/^\0+/, '');
  } else {
    const origin = ABSOLUTE.exec(value);
    // A named host is another service: its path says nothing about this
    // repository's routes, and a literal absolute URL links none today.
    if (origin && !LOOPBACK.has(origin[1].toLowerCase())) return undefined;
    rest = origin ? value.slice(origin[0].length) : value;
  }
  const path = withoutTrailingSlashes(rest);
  return BASE_PATH.test(path) ? path : undefined;
}

/**
 * Read the path of a URL base from its initializer, following only stable
 * bindings of the same file.
 *
 *   '/api'                              → /api
 *   'http://localhost:3001/api/'        → /api   (a loopback host only)
 *   process.env.API_URL || '/api'       → /api   (the declared default)
 *   `${location.origin}/api/v1`         → /api/v1 (a leading part that is not static)
 *   ROOT + '/v1', with ROOT = '/api'    → /api/v1
 *
 * An origin alone, a named host (`https://api.example.com/v1`), a relative
 * value and a conditional give undefined. So does a value built from an import
 * or from a binding assigned again: either may itself carry a path, so it is
 * never taken for an origin, nor skipped for the default of `||`. That default
 * is read after an environment read only: `config.api ?? '/api'` gives
 * undefined.
 */
export function readUrlBasePath(
  expression: Node | null | undefined,
  lookup: (name: Node) => UrlBaseBinding,
): string | undefined {
  const active = new Set<string>();
  let remaining = 256;
  // The text of the value, with NOT_STATIC for each part that is not static.
  // Undefined declines the whole value.
  const read = (input: Node | null | undefined, depth = 0): string | undefined => {
    const node = transparent(input);
    if (!node || depth > 32 || --remaining < 0) return undefined;
    switch (node.type) {
      case 'string':
        return node.text.slice(1, -1);
      case 'template_string':
        return readTemplate(node, depth);
      case 'binary_expression':
        return readBinary(node, depth);
      case 'identifier':
        return readName(node, depth);
      default:
        return NOT_STATIC;
    }
  };
  const readTemplate = (node: Node, depth: number): string | undefined => {
    let out = '';
    for (const child of node.namedChildren) {
      if (child.type === 'string_fragment') {
        out += child.text;
        continue;
      }
      // Anything but a substitution is an escape, which requires runtime decoding.
      const value =
        child.type === 'template_substitution'
          ? read(
              child.namedChildren.find((item) => item.type !== 'comment'),
              depth + 1,
            )
          : undefined;
      if (value === undefined) return undefined;
      out += value;
    }
    return out;
  };
  const readBinary = (node: Node, depth: number): string | undefined => {
    const operator = node.childForFieldName('operator')?.text;
    const left = read(node.childForFieldName('left'), depth + 1);
    const right = () => read(node.childForFieldName('right'), depth + 1);
    if (operator === '+') {
      const tail = left === undefined ? undefined : right();
      return tail === undefined ? undefined : left + tail;
    }
    if (operator !== '||' && operator !== '??') return NOT_STATIC;
    // An environment read is unset in a run nobody configured, which leaves
    // the declared default. Any other left side that is not static may hold
    // another path, as one that declines does (an import, a binding assigned
    // again).
    if (left === NOT_STATIC)
      return unsetByDefault(node.childForFieldName('left')) ? right() : undefined;
    return operator === '||' && left === '' ? right() : left;
  };
  const readName = (node: Node, depth: number): string | undefined => {
    const bound = lookup(node);
    if (bound === 'opaque') return undefined;
    if (!bound || active.has(bound.id)) return NOT_STATIC;
    active.add(bound.id);
    const result = read(bound.value, depth + 1);
    active.delete(bound.id);
    return result;
  };
  const value = read(expression);
  return value === undefined ? undefined : pathOfBase(value);
}

/**
 * Whether a URL template opens with one `${name}` followed by a path, the only
 * shape a base path is spliced into. Returns the node naming the base.
 */
export function urlBaseName(url: Node | null | undefined): Node | undefined {
  // Only a template has a substitution for its first part.
  const [first, second] = url?.namedChildren ?? [];
  if (first?.type !== 'template_substitution') return undefined;
  if (!second?.text.startsWith('/') || second.text.startsWith('//')) return undefined;
  // `withUrlBasePath` ends the substitution at its first closing brace.
  if (first.text.indexOf('}') !== first.text.length - 1) return undefined;
  const name = transparent(first.namedChildren.find((child) => child.type !== 'comment'));
  return name?.type === 'identifier' ? name : undefined;
}

/**
 * The request URL with its leading `${name}` replaced by the base path, or
 * undefined when the URL does not open with one. Accepts the template with or
 * without its backticks, the two spellings the extractors record.
 */
export function withUrlBasePath(fetchURL: string, path: string): string | undefined {
  const start = fetchURL.startsWith('`') ? 1 : 0;
  if (!fetchURL.startsWith('${', start)) return undefined;
  const end = fetchURL.indexOf('}', start);
  if (end < 0 || fetchURL[end + 1] !== '/') return undefined;
  return fetchURL.slice(0, start) + path + fetchURL.slice(end + 1);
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
    const path = pathOf(call.filePath, call.urlBase.specifier, call.urlBase.importedName);
    const resolved = { ...call };
    if (path === undefined) delete resolved.urlBase;
    else resolved.urlBase = { kind: 'path', path };
    return resolved;
  });
}
