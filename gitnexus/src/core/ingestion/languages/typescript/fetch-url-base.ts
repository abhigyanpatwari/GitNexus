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
import {
  TRANSPARENT_EXPRESSION_TYPES,
  transparentInner,
} from '../../route-extractors/lexical-bindings.js';

type Node = Parser.SyntaxNode;

import { hasDotSegment, INTERPOLATION } from '../../route-extractors/fetch-url-base.js';
import { STANDARD_GLOBALS } from './standard-globals.js';

/**
 * Stands for a part of a value that is not static and may be an origin:
 * `location.origin`, an environment read, a parameter, a call on those (see
 * `originLike`). At the start of a value it is taken for an origin, by the
 * same convention as the leading `${…}` of a request URL; anywhere else it is
 * not a path character, and the value is declined.
 */
const NOT_STATIC = '\0';
/**
 * Plain segments only. The path is spliced into a template, so it must not
 * read as one; an escape, a query string or an empty segment (`//host`, a
 * slash that ends the value) is not a plain segment either.
 */
const BASE_PATH = /^(?:\/[\w.~@%-]+)+$/;
/**
 * `http://host[:port]`, `https://host[:port]` or `//host[:port]`, capturing the
 * host and the port. A URL of another scheme (`ws:`, `mongodb:`) is not a
 * request `fetch` sends.
 */
const ABSOLUTE = /^(?:https?:)?\/\/(\[[^\]/?#]*\]|[^/?#:]*)(?::(\d{0,5}))?(?=[/?#]|$)/i;
/** Hosts that name this machine, where a development default points at the repository's own server. */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '0.0.0.0', '[::1]']);
/**
 * An integer written in plain decimal digits, short enough to be exact: its
 * text is the string it becomes in a template (`localhost:${PORT}`, `/v${2}`).
 * `010`, `1e3`, `0x10`, `1_000` and `10n` are written otherwise than they print.
 */
const DECIMAL = /^(?:0|[1-9]\d{0,14})$/;
/** A key a call selects a value by: `getEnv('API_HOST')`, `config.get('api.host')`. */
const KEY = /^[\w$.:-]+$/;
/** The standard functions of text that fold on a literal argument. */
const TEXT_FUNCTIONS: ReadonlyMap<string, (text: string) => string> = new Map([
  ['String', String],
  ['encodeURIComponent', encodeURIComponent],
  ['decodeURIComponent', decodeURIComponent],
  ['encodeURI', encodeURI],
  ['decodeURI', decodeURI],
  ['atob', atob],
  ['btoa', btoa],
]);
/** The variables Vite gives a value in every build: none is unset, and none is an origin. */
const VITE_BUILT_INS: ReadonlySet<string> = new Set(['BASE_URL', 'MODE', 'DEV', 'PROD', 'SSR']);
/** Where the access to a value is a write to it. */
const WRITE_TYPES: ReadonlySet<string> = new Set([
  'assignment_expression',
  'augmented_assignment_expression',
  'update_expression',
  'unary_expression',
  'pair_pattern',
  'array_pattern',
  'rest_pattern',
  'assignment_pattern',
  'for_in_statement',
]);

function transparent(node: Node | null | undefined): Node | null {
  let current = node;
  while (current && TRANSPARENT_EXPRESSION_TYPES.has(current.type))
    current = transparentInner(current);
  return current ?? null;
}

/** The text of a string that holds no escape, as a key or a name; undefined otherwise. */
export function plainString(node: Node | null | undefined): string | undefined {
  if (node?.type !== 'string' || node.namedChildCount > 1) return undefined;
  const fragment = node.namedChildren[0];
  if (!fragment) return '';
  return fragment.type === 'string_fragment' ? fragment.text : undefined;
}

/** The key a member access names, when its text decides it: `.name` or `['name']`. */
export function memberKey(node: Node | null | undefined): string | undefined {
  if (node?.type === 'member_expression') return node.childForFieldName('property')?.text;
  return node?.type === 'subscript_expression'
    ? plainString(transparent(node.childForFieldName('index')))
    : undefined;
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

export const GLOBAL_OBJECTS: ReadonlySet<string> = new Set([
  'window',
  'self',
  'globalThis',
  'global',
]);

/** What the reading of a base value asks of the file that declares it. */
export interface UrlBaseScope {
  /** What a name is bound to where it is read. */
  binding(name: Node): UrlBaseBinding;
  /**
   * Whether the file assigns this name, or a member through it:
   * `API_ROOT = …`, `window.API_ROOT = …`, `config.api = …`. With `key`,
   * whether it assigns that member read off the name: `window.API_ROOT` is
   * assigned by `API_ROOT = …` as well.
   */
  assignsThrough(name: string, key?: string): boolean;
  /** Whether the file does nothing with its environment but read variables of it (`readsEnvironmentOnly`). */
  readsEnvironmentOnly(): boolean;
}

/**
 * What holds the environment a node names: `process` for `process.env` and
 * `process['env']`, `import.meta` for `import.meta.env`, `globalThis.process`
 * for the environment read through a global, each under another name too
 * (`const meta = import.meta`). Null for any other node, and for a `process`
 * the file binds (`function setEnv(process) { … }`), which is not the global
 * one.
 */
function environmentOwner(node: Node, binding: UrlBaseScope['binding']): Node | null {
  if (memberKey(node) !== 'env') return null;
  // What a name stands for, through the bindings that only rename it.
  const seen = new Set<number>();
  const renamed = (input: Node | null | undefined): Node | null => {
    let current = transparent(input);
    while (current?.type === 'identifier' && !seen.has(current.id)) {
      seen.add(current.id);
      const bound = binding(current);
      if (!bound || typeof bound === 'string') break;
      current = transparent(bound.value);
    }
    return current;
  };
  const owner = renamed(node.childForFieldName('object'));
  if (owner?.type === 'meta_property') return owner.text.startsWith('import') ? owner : null;
  const through = memberKey(owner) === 'process';
  const global = through ? renamed(owner?.childForFieldName('object')) : owner;
  if (
    global?.type !== 'identifier' ||
    (through ? !GLOBAL_OBJECTS.has(global.text) : global.text !== 'process')
  )
    return null;
  // In a script, a `var process` of the file is what `globalThis.process` names.
  const property = owner?.type === 'member_expression' ? owner.childForFieldName('property') : null;
  return binding(global) === undefined && (!property || binding(property) === undefined)
    ? owner
    : null;
}

/** The node that uses `node`, past the wrappers around it, and `node` as that user sees it. */
function userOf(node: Node): [user: Node | null, used: Node] {
  let used = node;
  let user = node.parent;
  while (user && TRANSPARENT_EXPRESSION_TYPES.has(user.type)) [used, user] = [user, user.parent];
  return [user, used];
}

/**
 * What the file does with an object where it names it: `read` a member of it,
 * give it to the declaration `declared` names (`const env = process.env`,
 * `const { API_URL } = process.env`), or anything `else`: write a member,
 * replace it, pass it to a call.
 */
function useOf(node: Node): 'read' | 'else' | { declared: Node | null } {
  const [access, object] = userOf(node);
  if (access?.type === 'variable_declarator') return { declared: access.childForFieldName('name') };
  const member = access?.type === 'member_expression' || access?.type === 'subscript_expression';
  if (!member || access.childForFieldName('object')?.id !== object.id) return 'else';
  const [user, target] = userOf(access);
  if (!user || !WRITE_TYPES.has(user.type)) return 'read';
  // The right side of an assignment and the operand of `!` or `typeof` are reads.
  const written =
    user.type === 'assignment_expression' || user.type === 'augmented_assignment_expression'
      ? user.childForFieldName('left')?.id === target.id
      : user.type !== 'unary_expression' || user.childForFieldName('operator')?.text === 'delete';
  return written ? 'else' : 'read';
}

/** The nodes that name something: a binding, a property, `import.meta`. */
const NAME_TYPES = [
  'identifier',
  'property_identifier',
  'shorthand_property_identifier',
  'shorthand_property_identifier_pattern',
  'meta_property',
];
const PATTERN_KEY_TYPES: ReadonlySet<string> = new Set([
  'shorthand_property_identifier_pattern',
  'pair_pattern',
]);
/** `shorthand_property_identifier_pattern` for `{ name }`, `pair_pattern` for the key of `{ name: local }`. */
function patternKeyType(node: Node): string {
  // A property name stands in a pattern only as the key of a pair.
  const pair = node.type === 'property_identifier' ? node.parent : null;
  return pair?.type === 'pair_pattern' ? pair.type : node.type;
}

/** Whether a node is used only to read a member whose key its text decides, or as the operand of `typeof`. */
function onlyReadFrom(node: Node): boolean {
  const [user, used] = userOf(node);
  if (user?.type === 'unary_expression')
    return user.childForFieldName('operator')?.text === 'typeof';
  const member = user?.type === 'member_expression' || user?.type === 'subscript_expression';
  return (
    member && user.childForFieldName('object')?.id === used.id && memberKey(user) !== undefined
  );
}

type ProcessBinding = (node: Node) => 'process' | 'env' | undefined;

function builtinEnvironment(node: Node, builtin?: ProcessBinding): boolean {
  if (memberKey(node) !== 'env') return false;
  const owner = transparent(node.childForFieldName('object'));
  if (!owner) return false;
  if (builtin?.(owner) === 'process') return true;
  if (owner.type !== 'call_expression' || owner.childForFieldName('function')?.text !== 'require')
    return false;
  const specifier = plainString(owner.childForFieldName('arguments')?.namedChildren[0]);
  return specifier === 'process' || specifier === 'node:process';
}

/**
 * Whether the file does nothing with its environment but read variables of
 * it, directly, by destructuring, or through an alias it only reads from
 * (`const env = process.env`). A write to a variable in any form, and the
 * environment or an alias of it given to a call
 * (`Object.assign(process.env, …)`), each give a variable a value the file
 * decides: none is then unset by default, and none is an origin. So does any
 * use of `process` or of `import.meta` themselves but to read a member
 * (`process.env`, `process.cwd()`, `typeof process`): passed on, bound to
 * another name or destructured, what holds the environment is out of sight.
 */
export function readsEnvironmentOnly(
  root: Node,
  binding: UrlBaseScope['binding'],
  builtin?: ProcessBinding,
): boolean {
  // Each alias by name, with the node that declares it.
  const aliases = new Map<string, number>();
  for (const node of root.descendantsOfType(['member_expression', 'subscript_expression'])) {
    if (!environmentOwner(node, binding) && !builtinEnvironment(node, builtin)) continue;
    const use = useOf(node);
    if (use === 'else') return false;
    if (use !== 'read' && use.declared?.type === 'identifier')
      aliases.set(use.declared.text, use.declared.id);
  }
  return root.descendantsOfType(NAME_TYPES).every((node) => {
    const text = node.text;
    // A name written with an escape (`\u0065nv`) is compared with nothing here.
    if (text.includes('\\')) return false;
    if (node.type === 'meta_property') return !text.startsWith('import') || onlyReadFrom(node);
    // `const { process } = globalThis`, `const { process: proc } = window`.
    if (text === 'process' && PATTERN_KEY_TYPES.has(patternKeyType(node))) return false;
    if (node.type === 'property_identifier') return true;
    const imported = builtin?.(node);
    if (
      imported &&
      !['import_clause', 'import_specifier', 'namespace_import'].includes(node.parent?.type ?? '')
    ) {
      return imported === 'env' ? useOf(node) === 'read' : onlyReadFrom(node);
    }
    if (text === 'process') return binding(node) !== undefined || onlyReadFrom(node);
    // An alias is the environment under another name, by that name anywhere in the file.
    return !aliases.has(text) || aliases.get(text) === node.id || useOf(node) === 'read';
  });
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
    // repository's routes, and a literal absolute URL links none today. A port
    // out of range is no URL at all.
    if (origin && (!LOOPBACK.has(origin[1].toLowerCase()) || Number(origin[2]) > 65_535))
      return undefined;
    path = origin ? value.slice(origin[0].length) : value;
  }
  return BASE_PATH.test(path) && !hasDotSegment(path) ? path : undefined;
}

/**
 * Read the path of a URL base from its initializer, following only stable
 * bindings of the same file.
 *
 *   '/api'                              → /api
 *   'http://localhost:3001/api'         → /api   (a loopback host only)
 *   process.env.API_URL || '/api'       → /api   (the declared default)
 *   `${location.origin}/api/v1`         → /api/v1 (a leading part that may be an origin)
 *   ROOT + '/v1', with ROOT = '/api'    → /api/v1
 *
 * The value is a string, a template, a `+` of such values, or a default: the
 * right side of `||` and `??` is read after an environment read, and `||` also
 * reads it after an empty string. Any other part declines the value, unless
 * it leads it and may be an origin (`originLike`).
 *
 * An origin alone, a named host (`https://api.example.com/v1`), a relative
 * value, and a path that ends with a slash or holds a `.` or `..` segment give
 * undefined. So does a value built from a binding whose value the file does
 * not give in one place (an import, a binding assigned again, a destructured
 * one): it is neither taken for an origin, nor skipped for a default.
 */
export function readUrlBasePath(
  expression: Node | null | undefined,
  scope: UrlBaseScope,
): string | undefined {
  // The reading is bounded, on generated code and on values that name each
  // other: 32 levels, 256 parts.
  let remaining = 256;
  const exhausted = (): boolean => --remaining < 0;
  const spent = (depth: number): boolean => depth > 32 || exhausted();
  // The text of the value, with NOT_STATIC for each part that is not static.
  // Undefined declines the whole value.
  const read = (input: Node | null | undefined, depth = 0): string | undefined => {
    let node = transparent(input);
    // An assignment has the value it assigns.
    while (node?.type === 'assignment_expression')
      node = transparent(node.childForFieldName('right'));
    if (!node || spent(depth)) return undefined;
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
        return DECIMAL.test(node.text) ? node.text : undefined;
      case 'call_expression':
        return foldTextFunction(node) ?? (originLike(node) ? NOT_STATIC : undefined);
      default:
        return originLike(node) ? NOT_STATIC : undefined;
    }
  };
  // `String('x')`, `encodeURIComponent('a b')`: a standard function of text called with a literal
  // gives the same string on every run, so it folds. With another argument it transforms something
  // and is no origin.
  const foldTextFunction = (call: Node): string | undefined => {
    const callee = transparent(call.childForFieldName('function'));
    if (callee?.type !== 'identifier' || STANDARD_GLOBALS.get(callee.text) !== 'text-function')
      return undefined;
    if (scope.binding(callee) !== undefined || scope.assignsThrough(callee.text)) return undefined;
    const argumentNodes = (call.childForFieldName('arguments')?.namedChildren ?? []).filter(
      (argument) => argument.type !== 'comment',
    );
    const literal = argumentNodes.length === 1 ? plainString(transparent(argumentNodes[0])) : null;
    try {
      return literal === null ? undefined : TEXT_FUNCTIONS.get(callee.text)?.(literal);
    } catch {
      return undefined;
    }
  };
  // The holder of the environment an object is: `process.env`,
  // `import.meta.env`, or a binding initialized to one.
  const environmentOf = (input: Node | null): Node | null => {
    let node = transparent(input);
    // The budget of the reading bounds a chain of aliases, a circular one too.
    while (node?.type === 'identifier' && !exhausted()) {
      const bound = scope.binding(node);
      if (!bound || typeof bound === 'string') return null;
      node = transparent(bound.value);
    }
    return node ? environmentOwner(node, scope.binding) : null;
  };
  // Whether an environment read is left unset by a run nobody configured:
  // `process.env.X`, `process.env['X']`, `import.meta.env.X`, `env.X` through
  // an alias, in a file that only reads its environment. Undefined for
  // anything else. A computed key may name any variable: false.
  const unsetVariable = (node: Node): boolean | undefined => {
    if (node.type !== 'member_expression' && node.type !== 'subscript_expression') return undefined;
    if (!environmentOf(node.childForFieldName('object'))) return undefined;
    return memberKey(node) !== undefined && scope.readsEnvironmentOnly();
  };
  // `BASE_URL`, `MODE` and the like, read from `import.meta.env` or from an
  // alias of it: Vite sets them in every build, to a path or a word.
  const viteBuiltIn = (node: Node): boolean =>
    VITE_BUILT_INS.has(memberKey(node) ?? '') &&
    environmentOf(node.childForFieldName('object'))?.type === 'meta_property';
  // Whether a part is a value the text does not show that may be an origin: a STRING, since a
  // request to a number, an object or `undefined` goes to `NaN/users` or `[object Object]/users`.
  // That is an environment variable read (`process.env.X`, `import.meta.env.X`, `Deno.env.get('X')`),
  // a call on a callee the file does not bind that selects a value by one string key
  // (`config.get('api')`, `getEnv('X')`) or takes nothing (`getOrigin()`), a member of a name the
  // file does not bind (`location.origin`, `window.location.origin`, `config.api`), `new URL(…)`
  // of an origin, a conditional between two of them, `&&`, `||` or `??` of two. A name the file
  // binds counts only as an alias of such a part (`const env = process.env`), and nothing the
  // file writes may enter it: no string but the empty one, no `this`, no module loaded in place,
  // no name the file assigns a member through.
  // A standard global (see `STANDARD_GLOBALS`) is never one: not as a name, not called
  // (`parseInt('X')`, `Math.random()`, `String(port)`), not read through (`JSON.stringify`,
  // `process.env` as an object), and a member of the object that holds the globals is one unless it
  // names a standard global (`window.parseInt`). `ROOT.replace(/\/$/, '')`, `flag ? '/v1' : '/v2'`,
  // `join(origin, 'api')`, `config.api` with `const config = { … }` and `require('config').api` are
  // not origins.
  const originLike = (input: Node | null | undefined, depth = 0): boolean => {
    const node = transparent(input);
    if (!node || spent(depth)) return false;
    const inner = (part: Node | null | undefined) => originLike(part, depth + 1);
    switch (node.type) {
      case 'identifier':
        return originName(node, inner);
      case 'meta_property':
        return node.text.startsWith('import');
      case 'member_expression':
      case 'subscript_expression':
        return originMember(node, inner, depth);
      case 'call_expression':
        return inner(node.childForFieldName('function')) && originArguments(node, depth);
      case 'new_expression':
        return (
          originConstructor(node.childForFieldName('constructor'), inner) &&
          originArguments(node, depth)
        );
      case 'await_expression':
        return inner(node.namedChildren.find((child) => child.type !== 'comment'));
      case 'ternary_expression':
        return ['consequence', 'alternative'].every((field) => {
          const branch = transparent(node.childForFieldName(field));
          return plainString(branch) === '' || inner(branch);
        });
      case 'binary_expression':
        return (
          ['&&', '||', '??'].includes(node.childForFieldName('operator')?.text ?? '') &&
          inner(node.childForFieldName('left')) &&
          inner(node.childForFieldName('right'))
        );
      default:
        return false;
    }
  };
  type Inner = (part: Node | null | undefined) => boolean;
  // A name: one the file does not bind, a parameter, or an alias of an origin.
  const originName = (node: Node, inner: Inner): boolean => {
    // A name written with an escape (`\u0041PI`) is compared with nothing here.
    const text = node.text;
    if (text === 'require' || text === 'eval' || text.includes('\\')) return false;
    if (scope.assignsThrough(text)) return false;
    const bound = scope.binding(node);
    if (bound === undefined) return !STANDARD_GLOBALS.has(text);
    if (bound === 'parameter') return true;
    return bound !== 'opaque' && inner(bound.value);
  };
  // `URL` the file does not bind: its `origin` and `href` are the origin of its argument.
  const originConstructor = (node: Node | null | undefined, inner: Inner): boolean => {
    const target = transparent(node);
    const global =
      target?.type === 'identifier' &&
      STANDARD_GLOBALS.get(target.text) === 'origin-constructor' &&
      scope.binding(target) === undefined &&
      !scope.assignsThrough(target.text);
    return global || inner(node);
  };
  // What a member is read from: the object that holds the globals (or the document), whose member
  // is a value unless it names a standard global, or an origin.
  const originHolder = (
    object: Node | null,
    key: string | undefined,
    inner: Inner,
    depth: number,
  ): boolean => {
    const kind =
      object?.type === 'identifier' && scope.binding(object) === undefined
        ? STANDARD_GLOBALS.get(object.text)
        : undefined;
    if (kind !== 'host' && kind !== 'document') return inner(object);
    // The holder is read one level down, as any other object of a member is.
    if (spent(depth + 1)) return false;
    // The file writes the holder itself (`Object.assign(window, …)`): any member may be its own.
    if (scope.assignsThrough(object?.text ?? '')) return false;
    // A member of the document is no global; one of the window is a value unless it is a global.
    return kind === 'document' || key === undefined || !STANDARD_GLOBALS.has(key);
  };
  // A member: an environment read by its own rule, else a member of an origin.
  const originMember = (node: Node, inner: Inner, depth: number): boolean => {
    if (viteBuiltIn(node)) return false;
    const unset = unsetVariable(node);
    if (unset !== undefined) return unset;
    const object = transparent(node.childForFieldName('object'));
    const key = memberKey(node);
    if (object?.type === 'identifier' && scope.assignsThrough(object.text, key)) return false;
    const index = transparent(node.childForFieldName('index'));
    const keyed = !index || index.type === 'string' || index.type === 'number' || inner(index);
    return keyed && originHolder(object, key, inner, depth);
  };
  // The arguments of a call on an origin. One key alone selects a value
  // (`getEnv('API_HOST')`, `Deno.env.get('API_URL')`). Otherwise each is an
  // origin itself, or what trims one (`.replace(/\/$/, '')`, `.slice(0, -1)`):
  // a regular expression, a number, the empty string.
  const originArguments = (call: Node, depth: number): boolean => {
    const values = (call.childForFieldName('arguments')?.namedChildren ?? [])
      .filter((argument) => argument.type !== 'comment')
      .map((argument) => transparent(argument));
    if (values.length === 1 && KEY.test(plainString(values[0]) ?? '')) return true;
    return values.every(
      (value) =>
        value?.type === 'regex' ||
        value?.type === 'number' ||
        // `-1`
        (value?.type === 'unary_expression' && value.namedChildren[0]?.type === 'number') ||
        plainString(value) === '' ||
        originLike(value, depth + 1),
    );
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
  // The text "0" alone cannot distinguish a falsy number from a truthy string.
  const isZeroLiteral = (input: Node | null): boolean => {
    let node = transparent(input);
    while (node?.type === 'identifier' && !exhausted()) {
      const bound = scope.binding(node);
      if (!bound || typeof bound === 'string') return false;
      node = transparent(bound.value);
    }
    return node?.type === 'number' && Number(node.text.replaceAll('_', '').replace(/n$/, '')) === 0;
  };
  const readBinary = (node: Node, depth: number): string | undefined => {
    const operator = node.childForFieldName('operator')?.text;
    if (operator !== '+' && operator !== '||' && operator !== '??')
      return originLike(node) ? NOT_STATIC : undefined;
    const leftNode = node.childForFieldName('left');
    const rightNode = node.childForFieldName('right');
    if (numeric(leftNode)) {
      if (numeric(rightNode)) return undefined;
      if (operator === '||' && isZeroLiteral(leftNode)) return read(rightNode, depth + 1);
      if (operator !== '+') return undefined;
    }
    const left = read(leftNode, depth + 1);
    const right = () => read(rightNode, depth + 1);
    if (operator !== '+') return readDefault(operator, leftNode, left, right);
    const tail = left === undefined ? undefined : right();
    return tail === undefined ? undefined : left + tail;
  };
  // `left || right` and `left ?? right`, once the left side is read. An
  // environment read is unset in a run nobody configured, which leaves the
  // declared default. Any other left side that is not static may hold another
  // path, as one that declines does (an import, a binding assigned again): the
  // value is an origin only if the right side is one too
  // (`window.API_HOST || location.origin`).
  const readDefault = (
    operator: string,
    leftNode: Node | null,
    left: string | undefined,
    right: () => string | undefined,
  ): string | undefined => {
    if (left !== NOT_STATIC) return operator === '||' && left === '' ? right() : left;
    if (unsetByDefault(leftNode)) return right();
    return right() === NOT_STATIC ? NOT_STATIC : undefined;
  };
  // Whether an expression may be a number where it is read: a literal, a
  // binding initialized to one, a sum of two, a default that is one. Each node
  // is judged once, since a chain of `+` asks again at every level; the budget
  // of the reading ends one that names itself.
  const numbers = new Map<number, boolean>();
  const numeric = (input: Node | null): boolean => {
    const node = transparent(input);
    if (!node) return false;
    const known = numbers.get(node.id);
    if (known !== undefined) return known;
    const result = !exhausted() && isNumber(node);
    numbers.set(node.id, result);
    return result;
  };
  const isNumber = (node: Node): boolean => {
    switch (node.type) {
      case 'number':
        return true;
      case 'identifier': {
        const bound = scope.binding(node);
        return !!bound && typeof bound !== 'string' && numeric(bound.value);
      }
      case 'assignment_expression':
        return numeric(node.childForFieldName('right'));
      case 'binary_expression': {
        const left = numeric(node.childForFieldName('left'));
        const right = () => numeric(node.childForFieldName('right'));
        return node.childForFieldName('operator')?.text === '+' ? left && right() : left || right();
      }
      default:
        return false;
    }
  };
  // Whether an expression is unset unless a deployment sets it: an environment
  // read, or a chain of them. A chain read as an origin is joined by `||`,
  // `??` or `&&` (`originLike`), and each leaves nothing when every read of it
  // is unset. Only there is the right side of `||` the value the repository
  // itself declares. A member of one of its objects (`config.api`), a call or
  // a parameter may hold another path.
  const unsetByDefault = (expression: Node | null): boolean => {
    // An explicit stack: generated `a ?? b ?? …` chains can be thousands deep.
    const pending = [expression];
    while (pending.length > 0) {
      const node = transparent(pending.pop());
      if (node?.type === 'binary_expression')
        pending.push(node.childForFieldName('left'), node.childForFieldName('right'));
      else if (!node || unsetVariable(node) !== true) return false;
    }
    return true;
  };
  const readName = (node: Node, depth: number): string | undefined => {
    const bound = scope.binding(node);
    if (bound === 'opaque') return undefined;
    if (!bound || bound === 'parameter') return originLike(node) ? NOT_STATIC : undefined;
    return read(bound.value, depth + 1);
  };
  const value = read(expression);
  return value === undefined ? undefined : pathOfBase(value);
}

/** The method of a direct platform request whose input is a URL string. */
export function fetchMethod(options: Node | undefined): string | undefined {
  if (!options || options.type === 'null') return 'GET';
  if (options.type !== 'object') return undefined;
  return options.namedChildren.reduce<string | undefined>(methodAfterOption, 'GET');
}

/** An unknown or computed option may set the method until a later plain key overrides it. */
function methodAfterOption(method: string | undefined, property: Node): string | undefined {
  if (property.type === 'comment') return method;
  if (property.type === 'shorthand_property_identifier') {
    return property.text === 'method' || property.text.includes('\\') ? undefined : method;
  }
  const key = property.childForFieldName('key') ?? property.childForFieldName('name');
  const name =
    key?.type === 'property_identifier' && !key.text.includes('\\') ? key.text : plainString(key);
  if (name === undefined || name === '__proto__') return undefined;
  if (name !== 'method') return method;
  const value = plainString(property.childForFieldName('value'));
  return value && /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/i.test(value)
    ? value.toUpperCase()
    : undefined;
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
 * replacement (`module.exports = { … }`) discards what was assigned before it
 * and detaches that alias; the last assignment of a name is the one that
 * holds. `framework-route-facts` treats a replacement the same way for routers.
 * A base read wrong becomes a wrong link, so the caller gives this reading only
 * the assignments that are a whole statement of the module body, and the
 * reading gives nothing unless every `module` and `exports` the file names is
 * the target of one of them:
 *
 *   module.exports = { API: '/api', ROOT };
 *   module.exports.API = '/api';
 *   exports.API = '/api';
 *
 * An assignment in a function, a branch or another expression,
 * `exports[key] = …`, `Object.assign(module.exports, …)` and any other use
 * leave the exports unknown. So does a replacement by anything but an object
 * written out with plain keys: a spread, a computed key or a method may hold
 * any name, and a value that is no object (`module.exports = '/api'`) takes no
 * member. No export named `default` is read: a default import and a `require`
 * do not agree on what that names in a CommonJS module.
 */
export function createCommonJsExports(): {
  /** `module.exports = right`, as a statement of the module body. */
  replace(right: Node | null): void;
  /** `module.exports.name = right` or, through the alias, `exports.name = right`, likewise. */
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
      writes = [];
      const value = transparent(right);
      opaque = value?.type !== 'object';
      for (const member of opaque ? [] : (value?.namedChildren ?? [])) {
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
      last.delete('default');
      // `{ __proto__: … }` sets the prototype of the object, not a member of it.
      last.delete('__proto__');
      return Array.from(last, ([name, value]) => ({ name, value }));
    },
  };
}

/** The name a member of an object literal is stored under, when its text decides it. */
function objectMemberName(member: Node): string | undefined {
  if (member.type === 'shorthand_property_identifier') return member.text;
  if (member.type !== 'pair') return undefined;
  const key = member.childForFieldName('key');
  if (key?.type !== 'property_identifier') return plainString(key);
  // A key written with an escape (`\u0041PI`) names another text than its own.
  return key.text.includes('\\') ? undefined : key.text;
}

/**
 * Whether a URL template opens with one `${name}` followed by a path, the only
 * shape a base path is spliced into. Returns the node naming the base.
 */
export function urlBaseName(url: Node | null | undefined): Node | undefined {
  // Only a template has a substitution for its first part.
  const parts = url?.namedChildren ?? [];
  const [first, second] = parts;
  if (first?.type !== 'template_substitution') return undefined;
  if (!second?.text.startsWith('/') || second.text.startsWith('//')) return undefined;
  // The node is the whole substitution, a brace in a comment or a string of it included.
  if (!writesPlainPath(parts)) return undefined;
  const name = transparent(first.namedChildren.find((child) => child.type !== 'comment'));
  return name?.type === 'identifier' ? name : undefined;
}

/**
 * Whether the parts of a template write the path the request is sent to: up
 * to the query or the fragment, no escape, which is decoded when the template
 * is evaluated, no tab or line break, which a URL drops, and no `.` or `..`
 * segment, which it resolves. A substitution stands for part of a segment,
 * whatever its own text holds. The grammar parts an escape (`\u002f`, `\x2e`,
 * `\/`, a backslash before a line break) off as an `escape_sequence` node, so
 * a `string_fragment` holds no backslash and any other part declines.
 */
function writesPlainPath(parts: readonly Node[]): boolean {
  let path = '';
  for (const part of parts) {
    if (part.type === 'template_substitution') {
      path += INTERPOLATION;
      continue;
    }
    if (part.type !== 'string_fragment' || part.text.includes(INTERPOLATION)) return false;
    const end = part.text.search(/[?#]/);
    path += end < 0 ? part.text : part.text.slice(0, end);
    if (end >= 0) break;
  }
  return !/[\t\r\n]/.test(path) && !path.includes('//') && !hasDotSegment(path);
}
