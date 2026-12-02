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
 * Stands for a part of a value that is not static and shows nothing of the
 * file: `location.origin`, an environment read, a parameter, a call on those.
 * At the start of a value it is taken for an origin, by the same convention as
 * the leading `${…}` of a request URL; anywhere else it is not a path
 * character, and the value is declined.
 */
const NOT_STATIC = '\0';
/**
 * Plain segments only. The path is spliced into a template, so it must not
 * read as one; an escape, a query string or an empty segment (`//host`, a
 * slash that ends the value) is not a plain segment either.
 */
const BASE_PATH = /^(?:\/[\w.~@%-]+)+$/;
/**
 * A `.` or `..` segment, written out or percent-encoded. The request resolves
 * it before it is sent, so the text is not the path a route is matched on.
 */
const DOT_SEGMENT = /\/(?:\.|%2e){1,2}(?=[/?#`]|$)/i;
/**
 * `http://host[:port]`, `https://host[:port]` or `//host[:port]`, capturing the
 * host. A URL of another scheme (`ws:`, `mongodb:`) is not a request `fetch` sends.
 */
const ABSOLUTE = /^(?:https?:)?\/\/(\[[^\]/?#]*\]|[^/?#:]*)(?::\d*)?(?=[/?#]|$)/i;
/** Hosts that name this machine, where a development default points at the repository's own server. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]']);
/** A port or a version written as digits is read as its text. */
const DIGITS = /^\d+$/;

function transparent(node: Node | null | undefined): Node | null {
  let current = node;
  while (current && TRANSPARENT_EXPRESSION_TYPES.has(current.type))
    current = transparentInner(current);
  return current ?? null;
}

/**
 * What a name inside a base value is bound to:
 *
 * - a stable binding with its initializer, which is followed;
 * - `opaque` for a binding of the file whose value this reading cannot name:
 *   an import, a binding assigned again or read before it is initialized, a
 *   parameter with a default, a destructured binding, a function, a class.
 *   It declines the value;
 * - `parameter` for a parameter without a default, which the caller gives;
 * - undefined for a name the file does not bind, a global.
 *
 * The last two are not static.
 */
export type UrlBaseBinding = { id: string; value: Node } | 'opaque' | 'parameter' | undefined;
type Lookup = (name: Node) => UrlBaseBinding;

/**
 * Whether an expression is `process.env`, through a `process` the file does
 * not bind, or `import.meta.env`. Read from the tree, so spacing, line breaks
 * and optional chaining make no difference.
 */
export function isEnvironmentObject(expression: Node | null | undefined, lookup: Lookup): boolean {
  const node = transparent(expression);
  if (node?.type !== 'member_expression' || node.childForFieldName('property')?.text !== 'env')
    return false;
  const owner = transparent(node.childForFieldName('object'));
  if (owner?.type === 'meta_property') return owner.text.startsWith('import');
  return owner?.type === 'identifier' && owner.text === 'process' && lookup(owner) === undefined;
}

/**
 * Whether an expression is unset unless a deployment sets it: an environment
 * read (`process.env.API_URL`, `import.meta.env.VITE_API`), or a `||` / `??`
 * chain of them. Only there is the right side of `||` the value the repository
 * itself declares. A member of one of its objects (`config.api`), a call or a
 * parameter may hold another path. So may `import.meta.env.BASE_URL`, which
 * Vite sets in every build.
 */
function unsetByDefault(expression: Node | null, lookup: Lookup): boolean {
  // An explicit stack: generated `a ?? b ?? …` chains can be thousands deep.
  const pending = [expression];
  while (pending.length > 0) {
    const node = transparent(pending.pop());
    if (node?.type === 'binary_expression') {
      const operator = node.childForFieldName('operator')?.text;
      if (operator !== '||' && operator !== '??') return false;
      pending.push(node.childForFieldName('left'), node.childForFieldName('right'));
    } else if (node?.type === 'member_expression' || node?.type === 'subscript_expression') {
      if (!isUnsetVariable(node, lookup)) return false;
    } else return false;
  }
  return true;
}

/** A variable of the environment, other than the `BASE_URL` that Vite sets on `import.meta.env`. */
function isUnsetVariable(read: Node, lookup: Lookup): boolean {
  const object = transparent(read.childForFieldName('object'));
  if (!isEnvironmentObject(object, lookup)) return false;
  const variable = read.childForFieldName('property') ?? read.childForFieldName('index');
  const viteBase = /^['"`]?BASE_URL['"`]?$/.test(variable?.text ?? '');
  return !viteBase || isProcessEnvironment(object);
}

/** Whether an environment object is `process.env`, not `import.meta.env`. */
function isProcessEnvironment(environment: Node | null): boolean {
  return transparent(environment?.childForFieldName('object'))?.type === 'identifier';
}

/** The path of a base value, or undefined when it adds none or is not a plain path. */
function pathOfBase(value: string): string | undefined {
  let path: string;
  if (value.startsWith(NOT_STATIC)) {
    // `${host}${port}/api`: every leading part that is not static is the origin.
    path = value.replace(/^\0+/, '');
  } else {
    const origin = ABSOLUTE.exec(value);
    // A named host is another service: its path says nothing about this
    // repository's routes, and a literal absolute URL links none today.
    if (origin && !LOOPBACK.has(origin[1].toLowerCase())) return undefined;
    path = origin ? value.slice(origin[0].length) : value;
  }
  return BASE_PATH.test(path) && !DOT_SEGMENT.test(path) ? path : undefined;
}

/**
 * Read the path of a URL base from its initializer, following only stable
 * bindings of the same file.
 *
 *   '/api'                              → /api
 *   'http://localhost:3001/api'         → /api   (a loopback host only)
 *   process.env.API_URL || '/api'       → /api   (the declared default)
 *   `${location.origin}/api/v1`         → /api/v1 (a leading part that is not static)
 *   ROOT + '/v1', with ROOT = '/api'    → /api/v1
 *
 * An origin alone, a named host (`https://api.example.com/v1`), a relative
 * value, a path that ends with a slash or holds a `.` or `..` segment, and a
 * conditional give undefined. So does a value built from a binding whose value
 * the file does not give in one place (an import, a binding assigned again, a
 * destructured one) or from a part that shows a path this reading does not
 * follow (`ROOT.replace(/\/$/, '')`, `config.api` with `config` declared in
 * the file): neither is taken for an origin, nor skipped for a default. The
 * right side of `||` and `??` is read after an environment read; `||` also
 * reads it after an empty string. `config.api ?? '/api'` gives undefined, and
 * so does every default of a file that assigns an environment variable
 * (`environmentWritten`).
 */
export function readUrlBasePath(
  expression: Node | null | undefined,
  lookup: Lookup,
  environmentWritten = false,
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
      // `module.exports = { API }` names the binding `API`.
      case 'shorthand_property_identifier':
        return readName(node, depth);
      case 'number':
        return DIGITS.test(node.text) ? node.text : undefined;
      // `exports.a = exports.b = '/api'`: an assignment has the value it assigns.
      case 'assignment_expression':
        return read(node.childForFieldName('right'), depth + 1);
      case 'member_expression':
      case 'subscript_expression':
        return readMember(node);
      default:
        return foreign(node) ? NOT_STATIC : undefined;
    }
  };
  // Whether a part this reading does not model shows nothing of the file: no
  // binding of the file, no `this`, no module loaded in place (`require(…)`,
  // `import(…)`) and no string with a slash, any of which may hold a path.
  // `getOrigin()` and `new URL(location.href).origin` show none;
  // `ROOT.replace(/\/$/, '')`, `flag ? '/v1' : '/v2'`, `String(imported)` and
  // `require('config').api` do.
  const foreign = (part: Node): boolean => {
    const pending = [part];
    for (let node = pending.pop(); node; node = pending.pop()) {
      if (--remaining < 0 || showsTheFile(node)) return false;
      for (const child of node.namedChildren) pending.push(child);
    }
    return true;
  };
  const showsTheFile = (node: Node): boolean => {
    switch (node.type) {
      case 'this':
      case 'import':
        return true;
      case 'identifier':
      case 'shorthand_property_identifier': {
        const bound = lookup(node);
        return bound === undefined ? node.text === 'require' : bound !== 'parameter';
      }
      case 'string':
      case 'template_string':
        return node.text.includes('/');
      default:
        return false;
    }
  };
  // What a member is read from decides it. An import, a binding assigned
  // again, an object or an array that the file writes with a path in it may
  // hold a path this reading does not follow, so the value is declined;
  // `location.origin`, `process.env.HOST` and a member of a parameter are not
  // static.
  const readMember = (member: Node): string | undefined => {
    let object: Node | null = member;
    while (--remaining >= 0) {
      while (object?.type === 'member_expression' || object?.type === 'subscript_expression')
        object = transparent(object.childForFieldName('object'));
      if (!object) return undefined;
      if (object.type !== 'identifier') return foreign(object) ? NOT_STATIC : undefined;
      const bound = lookup(object);
      if (bound === 'opaque') return undefined;
      if (!bound || bound === 'parameter') return NOT_STATIC;
      object = transparent(bound.value);
    }
    return undefined;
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
    if (operator !== '+' && operator !== '||' && operator !== '??')
      return foreign(node) ? NOT_STATIC : undefined;
    const left = read(node.childForFieldName('left'), depth + 1);
    const right = () => read(node.childForFieldName('right'), depth + 1);
    if (operator === '+') {
      const tail = left === undefined ? undefined : right();
      return tail === undefined ? undefined : left + tail;
    }
    // An environment read is unset in a run nobody configured, which leaves
    // the declared default. Any other left side that is not static may hold
    // another path, as one that declines does (an import, a binding assigned
    // again).
    if (left === NOT_STATIC)
      return !environmentWritten && unsetByDefault(node.childForFieldName('left'), lookup)
        ? right()
        : undefined;
    return operator === '||' && left === '' ? right() : left;
  };
  const readName = (node: Node, depth: number): string | undefined => {
    const bound = lookup(node);
    if (bound === 'opaque') return undefined;
    if (!bound || bound === 'parameter' || active.has(bound.id)) return NOT_STATIC;
    active.add(bound.id);
    const result = read(bound.value, depth + 1);
    active.delete(bound.id);
    return result;
  };
  const value = read(expression);
  return value === undefined ? undefined : pathOfBase(value);
}

/** One CommonJS export and the expression assigned to it. */
export interface CommonJsExport {
  name: string;
  value: Node;
}

/**
 * The CommonJS exports of a module, read as its body runs.
 *
 * `exports` is the object `module.exports` holds when the module starts, so a
 * replacement (`module.exports = …`) discards what was assigned before it and
 * detaches that alias; the last assignment of a name is the one that holds.
 * `framework-route-facts` treats a replacement the same way for routers. A base read wrong
 * becomes a wrong link, so this reading gives nothing unless every `module`
 * and `exports` the file names is the target of a plain assignment in the
 * module body:
 *
 *   module.exports = { API: '/api', ROOT }    module.exports = '/api'
 *   module.exports.API = '/api'               exports.API = '/api'
 *
 * An assignment in a function or a branch, `exports[key] = …`,
 * `Object.assign(module.exports, …)` and any other use leave the exports
 * unknown, as does an exported object with a spread, a computed key or a
 * method, which may hold any name.
 */
export function createCommonJsExports(): {
  /** `module.exports = right`, in the module body. */
  replace(right: Node | null): void;
  /** `module.exports.name = right` or, through the alias, `exports.name = right`, in the module body. */
  set(name: string, right: Node | null, alias: boolean): void;
  /** The exports to read. `named` counts the `module` and `exports` identifiers of the file. */
  values(named: number): CommonJsExport[];
} {
  let assignments = 0;
  let replaced = false;
  let opaque = false;
  let writes: (CommonJsExport & { alias: boolean })[] = [];
  return {
    replace(right) {
      assignments++;
      replaced = true;
      opaque = false;
      writes = [];
      const value = transparent(right);
      if (value?.type !== 'object') {
        if (value) writes.push({ name: 'default', value, alias: false });
        return;
      }
      for (const member of value.namedChildren) {
        const name = objectMemberName(member);
        if (name !== undefined)
          writes.push({ name, value: member.childForFieldName('value') ?? member, alias: false });
        else if (member.type !== 'comment') opaque = true;
      }
    },
    set(name, right, alias) {
      assignments++;
      if (right) writes.push({ name, value: right, alias });
    },
    values(named) {
      // Any other use of `module` or `exports` may read or write an export.
      if (opaque || named !== assignments) return [];
      const last = new Map<string, Node>();
      for (const { name, value, alias } of writes) if (!(alias && replaced)) last.set(name, value);
      return Array.from(last, ([name, value]) => ({ name, value }));
    },
  };
}

/** The name a member of an object literal is stored under, when its text decides it. */
function objectMemberName(member: Node): string | undefined {
  if (member.type === 'shorthand_property_identifier') return member.text;
  if (member.type !== 'pair') return undefined;
  const key = member.childForFieldName('key');
  if (key?.type === 'property_identifier') return key.text;
  // A string key without an escape: one fragment, or none for `''`.
  if (key?.type !== 'string' || key.namedChildCount > 1) return undefined;
  const fragment = key.namedChildren[0];
  if (!fragment) return '';
  return fragment.type === 'string_fragment' ? fragment.text : undefined;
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
  const rest = fetchURL.slice(end + 1);
  // `${API}/../admin` leaves the base: the spliced text is not the path requested.
  if (DOT_SEGMENT.test(rest)) return undefined;
  return fetchURL.slice(0, start) + path + rest;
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
