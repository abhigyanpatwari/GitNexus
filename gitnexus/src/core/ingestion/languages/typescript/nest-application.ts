/**
 * What one file says about NestJS applications and modules: the lists of a
 * `@Module()` class, and each `NestFactory.create()` call with the global
 * prefix set on the application it returns. `nest-global-prefix.ts` joins them
 * across files; nothing here decides which controller an application serves.
 *
 * A prefix is recorded only in the one shape that leaves no doubt about the
 * value the application ends up with:
 *
 *   const app = await NestFactory.create(AppModule);
 *   app.setGlobalPrefix('api', { exclude: ['health'] });
 *
 * that is, a binding initialized by the awaited call, and ONE call on it,
 * written as a statement of the block that declares the binding, with literal
 * arguments. A second call, a call under a condition or in a callback, a
 * prefix held in a constant, a binding that is reassigned or handed to code of
 * the repository: each of them is a way for the application to end up with
 * another prefix than the one read, so each records the application without a
 * prefix. Its routes then stay where they are.
 *
 * `app.enableVersioning()` is read under the same rules, as one more
 * statement of that block: its options must be literals, and it must come
 * before the application starts, since Nest builds every route path at
 * startup. URI versioning is recorded for `nest-global-prefix.ts` to put the
 * version segment in; the other kinds of versioning leave URLs as they are. An
 * application that enables versioning without setting a prefix is recorded
 * with an empty one.
 */

import type Parser from 'tree-sitter';
import { canonicalTypeScriptName } from './identifiers.js';
import { plainString, propertyName } from '../../route-extractors/data-route-table.js';
import {
  LEXICAL_FUNCTION_TYPES,
  TRANSPARENT_EXPRESSION_TYPES,
  type LexicalBindings,
} from '../../route-extractors/lexical-bindings.js';
import {
  UNREADABLE_NEST_VERSIONS,
  type NestApplicationFacts,
  type NestGlobalPrefix,
  type NestModuleFacts,
  type NestPrefixExclusion,
  type NestUriVersioning,
  type NestVersion,
  type NestVersions,
} from '../../route-extractors/nest-global-prefix.js';
import type { NestBaseRef } from '../../route-extractors/nest-inherited-routes.js';

type Node = Parser.SyntaxNode;

/** A runtime import binding of the file: the module specifier and the exported name. */
export type NestImport = { readonly source: string; readonly name: string };

/** What the extractor of `nest.ts` already knows about the file. */
export interface NestFileScope {
  /** Runtime named imports by local name; `undefined` for a name bound twice or erased. */
  readonly imports: ReadonlyMap<string, NestImport | undefined>;
  /** The reference another pass can follow for a class name used at module level. */
  readonly classRef: (name: string) => NestBaseRef | undefined;
}

/** A bootstrap can refer to version settings through a runtime namespace import. */
export interface NestApplicationScope extends NestFileScope {
  readonly namespaces: ReadonlyMap<string, string | undefined>;
}

const NEST_COMMON = '@nestjs/common';
const NEST_CORE = '@nestjs/core';

/** Cheap gate: a `@Module()` decorator needs the name `Module` bound in the file. */
export const NEST_MODULE_HINT = /\bModule\b/;
/** Cheap gate: an alias still imports the name `NestFactory`. */
export const NEST_APPLICATION_HINT = 'NestFactory';

const isExport = (
  scope: NestFileScope,
  identifier: Node | null | undefined,
  source: string,
  name: string,
): boolean => {
  if (identifier?.type !== 'identifier') return false;
  const imported = scope.imports.get(identifier.text);
  return imported?.source === source && imported.name === name;
};

/**
 * Whether `node` names the export `name` of `source` through a module-level
 * binding: an identifier its named import binds, or `N.name` with `N` a
 * namespace import of `source`.
 */
function namesExport(
  scope: NestApplicationScope,
  node: Node | null | undefined,
  source: string,
  name: string,
  atModule: (identifier: Node) => boolean,
): boolean {
  if (node?.type === 'identifier') return atModule(node) && isExport(scope, node, source, name);
  if (node?.type !== 'member_expression') return false;
  const namespace = node.childForFieldName('object');
  const property = node.childForFieldName('property');
  return (
    namespace?.type === 'identifier' &&
    atModule(namespace) &&
    scope.namespaces.get(namespace.text) === source &&
    property?.type === 'property_identifier' &&
    canonicalTypeScriptName(property.text) === name
  );
}

/** The named children of a node that are not comments. */
const parts = (node: Node): Node[] => node.namedChildren.filter((c) => c.type !== 'comment');

/** The name an object key gives its property, escapes decoded: `\u0076ersion` is `version`. */
export function optionKey(key: Node): string | null {
  const name = propertyName(key);
  return name !== null && key.type !== 'string' ? canonicalTypeScriptName(name) : name;
}

/**
 * The values of an object literal by key, or `undefined` when any member
 * could hide one: a spread, a computed key, a shorthand, a method, or a key
 * written twice. Reading the readable members of such an object would report
 * a list the runtime object does not have.
 */
function literalObject(node: Node): Map<string, Node> | undefined {
  if (node.type !== 'object') return undefined;
  const values = new Map<string, Node>();
  for (const member of parts(node)) {
    if (member.type !== 'pair') return undefined;
    const key = member.childForFieldName('key');
    const value = member.childForFieldName('value');
    const name = key && optionKey(key);
    if (name == null || !value || values.has(name)) return undefined;
    values.set(name, value);
  }
  return values;
}

/** The identifier an arrow function returns as an expression: the `X` of `() => X`. */
function arrowResult(node: Node | undefined): Node | undefined {
  const body = node?.type === 'arrow_function' ? node.childForFieldName('body') : null;
  return body?.type === 'identifier' ? body : undefined;
}

/** The registration of module paths, `RouterModule.register(…)`, as a list element. */
const MODULE_PATHS = Symbol('module paths');

/**
 * What one element of a `@Module()` list stands for: the identifier of a
 * class, the registration of module paths, or nothing this file can read.
 */
function listedElement(
  element: Node,
  scope: NestFileScope,
): Node | typeof MODULE_PATHS | undefined {
  if (element.type === 'identifier') return element;
  if (element.type !== 'call_expression') return undefined;
  const callee = element.childForFieldName('function');
  if (isExport(scope, callee, NEST_COMMON, 'forwardRef')) {
    const args = element.childForFieldName('arguments');
    return arrowResult(args ? parts(args)[0] : undefined);
  }
  const registersPaths =
    callee?.type === 'member_expression' &&
    isExport(scope, callee.childForFieldName('object'), NEST_CORE, 'RouterModule');
  return registersPaths ? MODULE_PATHS : undefined;
}

/** Local array literals whose binding is private and used only to spread its elements. */
const spreadArrays = new WeakMap<Parser.Tree, Map<string, Node>>();
function privateArrays(root: Node): Map<string, Node> {
  const arrays = new Map<string, Node>();
  const declarations = new Set<number>();
  for (const declarator of root.descendantsOfType('variable_declarator')) {
    const statement = declarator.parent;
    if (statement?.parent?.id !== root.id || statement.firstChild?.text !== 'const') continue;
    const name = declarator.childForFieldName('name');
    const array = declarator.childForFieldName('value');
    if (name?.type !== 'identifier' || array?.type !== 'array') continue;
    arrays.set(canonicalTypeScriptName(name.text), array);
    declarations.add(name.id);
  }
  for (const ref of root.descendantsOfType(['identifier', 'shorthand_property_identifier'])) {
    const name = canonicalTypeScriptName(ref.text);
    if (!arrays.has(name) || declarations.has(ref.id)) continue;
    if (ref.parent?.type !== 'spread_element' || ref.parent.parent?.type !== 'array')
      arrays.delete(name);
  }
  return arrays;
}

function spreadArray(element: Node): Node | undefined {
  const value = element.firstNamedChild;
  if (value?.type === 'array') return value;
  if (value?.type !== 'identifier') return undefined;
  const tree = value.tree;
  let arrays = spreadArrays.get(tree);
  if (!arrays) {
    arrays = privateArrays(tree.rootNode);
    spreadArrays.set(tree, arrays);
  }
  const array = arrays.get(canonicalTypeScriptName(value.text));
  return array && array.endIndex < value.startIndex ? array : undefined;
}

/** Read known entries even when another entry conceals additional controllers or modules. */
function listedClasses(list: Node | undefined, scope: NestFileScope) {
  const refs: NestBaseRef[] = [];
  let routed = false;
  let incomplete = list !== undefined && list.type !== 'array';
  const record = (element: Node) => {
    const listed = listedElement(element, scope);
    if (listed === MODULE_PATHS) routed = true;
    else {
      const ref = listed && scope.classRef(listed.text);
      if (ref) refs.push(ref);
      else incomplete = true;
    }
  };
  if (list?.type === 'array') {
    for (const element of parts(list)) {
      if (element.type !== 'spread_element') record(element);
      else {
        const array = spreadArray(element);
        if (array) parts(array).forEach(record);
        else incomplete = true;
      }
    }
  }
  return { refs, routed, incomplete };
}

/**
 * What a class's `@Module()` decorator lists, or `undefined` when the class
 * carries none this file can read. `decorators` are the decorator nodes of
 * the class.
 */
export function nestModuleFacts(
  decorators: readonly Node[],
  scope: NestFileScope,
): NestModuleFacts | undefined {
  for (const decorator of decorators) {
    const call = decorator.namedChild(0);
    if (call?.type !== 'call_expression') continue;
    if (!isExport(scope, call.childForFieldName('function'), NEST_COMMON, 'Module')) continue;
    const args = call.childForFieldName('arguments');
    const metadata = args && parts(args)[0];
    const values = metadata && literalObject(metadata);
    if (!values) return { controllers: [], imports: [], incomplete: true };
    const imports = listedClasses(values.get('imports'), scope);
    const controllers = listedClasses(values.get('controllers'), scope);
    return {
      controllers: controllers.refs,
      imports: imports.refs,
      ...(controllers.incomplete || imports.incomplete ? { incomplete: true as const } : {}),
      ...(imports.routed ? { routed: true as const } : {}),
    };
  }
  return undefined;
}

/** `RequestMethod.GET` → `GET`; `RequestMethod.ALL` → every method. */
function requestMethod(
  node: Node,
  scope: NestFileScope,
  atModule: (node: Node) => boolean,
): { method?: string } | undefined {
  if (node.type !== 'member_expression') return undefined;
  const receiver = node.childForFieldName('object');
  if (!receiver || !atModule(receiver) || !isExport(scope, receiver, NEST_COMMON, 'RequestMethod'))
    return undefined;
  const member = node.childForFieldName('property');
  if (member?.type !== 'property_identifier') return undefined;
  const method = canonicalTypeScriptName(member.text);
  return method === 'ALL' ? {} : { method };
}

/** One element of `exclude`: a path, or `{ path, method }`. */
function exclusion(
  node: Node,
  scope: NestFileScope,
  atModule: (node: Node) => boolean,
): NestPrefixExclusion | undefined {
  const path = plainString(node);
  if (path !== null) return { path };
  const entry = literalObject(node);
  // A `version` on the entry narrows it to one version of the route; see the header.
  if (entry?.size !== 2) return undefined;
  const entryPath = entry.get('path');
  const entryMethod = entry.get('method');
  const literal = entryPath && plainString(entryPath);
  const method = entryMethod && requestMethod(entryMethod, scope, atModule);
  return literal == null || !method ? undefined : { path: literal, ...method };
}

/**
 * The versions a version value declares, read the way Nest reads `@Version()`,
 * a controller's `version` and `defaultVersion`: a string, `VERSION_NEUTRAL`
 * (`isNeutral` recognizes it), or an array of them. An empty string adds no
 * segment, as `VERSION_NEUTRAL` does, and an empty array serves nothing.
 * Anything else is `false`, an empty string inside an array included. On a
 * handler an empty string gives way to the controller's version instead; the
 * caller reads that case.
 */
export function literalVersions(node: Node, isNeutral: (node: Node) => boolean): NestVersions {
  if (plainString(node) === '') return [null];
  const one = (value: Node): NestVersion | undefined => {
    const text = plainString(value);
    if (text !== null) return text === '' ? undefined : text;
    return isNeutral(value) ? null : undefined;
  };
  const values = node.type === 'array' ? parts(node) : [node];
  const versions = values.map((value) => one(value));
  return versions.every((v) => v !== undefined) ? versions : UNREADABLE_NEST_VERSIONS;
}

/** The kinds of `VersioningType`; only `URI` changes a URL. */
const VERSIONING_TYPES = new Set(['URI', 'HEADER', 'MEDIA_TYPE', 'CUSTOM']);

/** The `prefix` of URI versioning: `v` by default, none for `false`, `null` when unreadable. */
function versionPrefix(node: Node | undefined): string | null {
  if (node === undefined) return 'v';
  if (node.type === 'false') return '';
  return plainString(node);
}

/**
 * The arguments of one `enableVersioning()` call: URI versioning, `null` for
 * another kind, or `undefined` when they cannot be read. Without an argument,
 * Nest enables URI versioning.
 */
function literalVersioning(
  call: Node,
  scope: NestApplicationScope,
  atModule: (node: Node) => boolean,
): NestUriVersioning | null | undefined {
  const args = call.childForFieldName('arguments');
  const list = args ? parts(args) : [];
  if (list.length === 0) return { prefix: 'v' };
  const options = list.length === 1 ? literalObject(list[0]) : undefined;
  const type = options?.get('type');
  if (!options || type?.type !== 'member_expression') return undefined;
  const receiver = type.childForFieldName('object');
  const member = type.childForFieldName('property');
  if (
    !namesExport(scope, receiver, NEST_COMMON, 'VersioningType', atModule) ||
    member?.type !== 'property_identifier'
  )
    return undefined;
  const kind = canonicalTypeScriptName(member.text);
  if (!VERSIONING_TYPES.has(kind)) return undefined;
  if (kind !== 'URI') return null;
  const prefix = versionPrefix(options.get('prefix'));
  if (prefix === null) return undefined;
  const fallback = options.get('defaultVersion');
  const isNeutral = (node: Node) =>
    namesExport(scope, node, NEST_COMMON, 'VERSION_NEUTRAL', atModule);
  return {
    prefix,
    ...(fallback === undefined ? {} : { defaultVersions: literalVersions(fallback, isNeutral) }),
  };
}

/** The arguments of one `setGlobalPrefix()` call, when every part of them is a literal. */
function literalPrefix(
  call: Node,
  scope: NestFileScope,
  atModule: (node: Node) => boolean,
): NestGlobalPrefix | undefined {
  const args = call.childForFieldName('arguments');
  const [first, second] = args ? parts(args) : [];
  const prefix = first && plainString(first);
  // The graph's route identity collapses repeated slashes. Nest preserves interior ones.
  if (prefix == null || prefix.includes('//')) return undefined;
  if (second === undefined) return { prefix, exclude: [] };
  const options = literalObject(second);
  if (!options || [...options.keys()].some((key) => key !== 'exclude')) return undefined;
  const list = options.get('exclude');
  if (list === undefined) return { prefix, exclude: [] };
  if (list.type !== 'array') return undefined;
  const exclude: NestPrefixExclusion[] = [];
  for (const element of parts(list)) {
    const entry = exclusion(element, scope, atModule);
    if (!entry) return undefined;
    exclude.push(entry);
  }
  return { prefix, exclude };
}

/** The expression a value is wrapped in, while the wrappers leave it unchanged. */
function unwrapped(node: Node): Node {
  let outer = node;
  while (outer.parent && TRANSPARENT_EXPRESSION_TYPES.has(outer.parent.type)) outer = outer.parent;
  return outer;
}

/** The identifier a callee starts with: the `a` of `a.b.c(…)` and of `new a.b(…)`. */
function calleeRoot(callee: Node | null): Node | undefined {
  let node = callee;
  while (node?.type === 'member_expression') node = node.childForFieldName('object');
  return node?.type === 'identifier' ? node : undefined;
}

/** What the uses of one application binding add up to. */
interface ApplicationUse {
  readonly name: Node;
  readonly declarator: Node;
  readonly functionId: number;
  /** `setGlobalPrefix()` calls made on the binding itself. */
  readonly prefixCalls: Node[];
  /** `enableVersioning()` calls made on the binding itself. */
  readonly versioningCalls: Node[];
  /** `init()` or `listen()` was called: Nest has built its routes. */
  started: boolean;
  /** A jump after the declaration can skip the statements that follow it. */
  exited: boolean;
  /** Specifiers of the imported callees the binding was passed to. */
  readonly handedTo: Set<string>;
  /** A use that can change the prefix, or the version segment, out of this file's sight. */
  opaque: boolean;
}

const PREFIX_AFFECTING = new Set(['setGlobalPrefix', 'enableVersioning']);

/** The callee of a call or of a `new` expression. */
function calleeOf(call: Node | null): Node | null {
  if (call?.type === 'call_expression') return call.childForFieldName('function');
  if (call?.type === 'new_expression') return call.childForFieldName('constructor');
  return null;
}

/** These application configuration methods return the same application instance. */
const FLUENT = new Set([
  'use',
  'enableCsrfProtection',
  'useSecurityHeaders',
  'enableVersioning',
  'setGlobalPrefix',
  'useWebSocketAdapter',
  'useGlobalFilters',
  'useGlobalPipes',
  'useGlobalInterceptors',
  'useGlobalGuards',
]);

function configurationUse(
  member: string,
  call: Node | undefined,
  direct: boolean,
  use: ApplicationUse,
  exited: boolean,
) {
  if (member === 'init' || member === 'listen') {
    // A nested function can be invoked before the prefix regardless of source order.
    const configured = use.prefixCalls.length || use.versioningCalls.length;
    if (!call || !configured || visibilityRoot(call).id !== use.functionId) use.opaque = true;
    else use.started = true;
  } else if (PREFIX_AFFECTING.has(member)) {
    // After startup the routes are built; after a return, the application may run without it.
    if (!direct || !call || use.started || exited) use.opaque = true;
    else if (member === 'setGlobalPrefix') use.prefixCalls.push(call);
    else use.versioningCalls.push(call);
  }
}

/** A direct member or a call chain rooted in the application binding. */
function recordMember(access: Node, use: ApplicationUse, exited: boolean): void {
  let current = access;
  for (;;) {
    const member = canonicalTypeScriptName(current.childForFieldName('property')?.text ?? '');
    const parent = current.parent;
    const call =
      parent?.type === 'call_expression' && calleeOf(parent)?.id === current.id
        ? parent
        : undefined;
    configurationUse(member, call, current.id === access.id, use, exited);
    if (!call || use.opaque) return;
    const result = unwrapped(call);
    const next = result.parent;
    if (next?.type === 'member_expression' && next.childForFieldName('object')?.id === result.id) {
      current = next;
      continue;
    }
    if (
      next?.type === 'subscript_expression' ||
      (FLUENT.has(member) && next?.type !== 'expression_statement')
    )
      use.opaque = true;
    return;
  }
}

/** The framework operations that consume an application without changing its routing prefix. */
function observesApplication(
  callee: Node | null,
  imported: NestImport,
  args: Node,
  value: Node,
): boolean {
  const position = parts(args).findIndex((argument) => argument.id === value.id);
  if (imported.source === '@nestjs/platform-ws') {
    return (
      imported.name === 'WsAdapter' &&
      args.parent?.type === 'new_expression' &&
      callee?.type === 'identifier' &&
      position === 0
    );
  }
  if (
    imported.source !== '@nestjs/swagger' ||
    imported.name !== 'SwaggerModule' ||
    callee?.type !== 'member_expression' ||
    callee.childForFieldName('object')?.type !== 'identifier'
  )
    return false;
  const method = callee.childForFieldName('property')?.text;
  return (method === 'setup' && position === 1) || (method === 'createDocument' && position === 0);
}

/** An arbitrary package can replace the prefix just as a local helper can. */
function recordArgument(
  args: Node,
  value: Node,
  use: ApplicationUse,
  scope: NestFileScope,
  atModule: (identifier: Node) => boolean,
): void {
  const callee = calleeOf(args.parent);
  const root = calleeRoot(callee);
  const imported = root && atModule(root) ? scope.imports.get(root.text) : undefined;
  if (imported && observesApplication(callee, imported, args, value))
    use.handedTo.add(imported.source);
  else use.opaque = true;
}

/** Classify one reference to the application binding. */
function recordUse(
  reference: Node,
  use: ApplicationUse,
  scope: NestFileScope,
  atModule: (identifier: Node) => boolean,
  exited: boolean,
): void {
  const value = unwrapped(reference);
  const parent = value.parent;
  if (parent?.type === 'member_expression' && parent.childForFieldName('object')?.id === value.id) {
    recordMember(parent, use, exited);
  } else if (parent?.type === 'arguments') {
    recordArgument(parent, value, use, scope, atModule);
  } else {
    // Returned, aliased, stored, spread, reassigned, read through a subscript.
    use.opaque = true;
  }
}

/** The function or module body in which a binding declared at `node` is visible. */
function visibilityRoot(node: Node): Node {
  for (let outer = node.parent; outer; outer = outer.parent) {
    if (LEXICAL_FUNCTION_TYPES.has(outer.type)) return outer;
  }
  return node.tree.rootNode;
}

const LOOP_TYPES: ReadonlySet<string> = new Set([
  'for_statement',
  'for_in_statement',
  'while_statement',
  'do_statement',
]);

/** Whether `outer` is the statement a `break` or `continue` with `label` leaves. */
function jumpsOut(jump: Node, outer: Node, label: string | undefined): boolean {
  if (label !== undefined)
    return (
      outer.type === 'labeled_statement' &&
      canonicalTypeScriptName(outer.childForFieldName('label')?.text ?? '') === label
    );
  return (
    LOOP_TYPES.has(outer.type) ||
    (jump.type === 'break_statement' && outer.type === 'switch_statement')
  );
}

/**
 * Whether an exit can skip the statements that follow it in the block that
 * declares the application. A `break` or `continue` that leaves a loop, a
 * `switch` or a label inside that block resumes in it.
 */
function skipsRest(exit: Node, use: ApplicationUse): boolean {
  if (exit.type === 'return_statement' || exit.type === 'throw_statement') return true;
  const block = use.declarator.parent?.parent;
  const labelNode = exit.childForFieldName('label');
  const label = labelNode ? canonicalTypeScriptName(labelNode.text) : undefined;
  for (let outer = exit.parent; outer && outer.id !== block?.id; outer = outer.parent) {
    if (jumpsOut(exit, outer, label)) return false;
  }
  return true;
}

/** Whether a call is a statement of the block that declares the application, after it. */
function unconditional(call: Node, use: ApplicationUse): boolean {
  const statement = call.parent;
  return (
    statement?.type === 'expression_statement' &&
    statement.parent?.id === use.declarator.parent?.parent?.id &&
    statement.startIndex >= use.declarator.endIndex
  );
}

/**
 * The prefix and the versioning of the freshly created application: at most
 * one direct, unconditional statement of each. Without a prefix statement the
 * prefix is empty, which is recorded only when versioning is enabled.
 */
function boundMount(
  use: ApplicationUse,
  scope: NestApplicationScope,
  atModule: (identifier: Node) => boolean,
): Pick<NestApplicationFacts, 'globalPrefix' | 'versioning' | 'handedTo'> {
  const calls = [...use.prefixCalls, ...use.versioningCalls];
  if (use.opaque || use.prefixCalls.length > 1 || use.versioningCalls.length > 1) return {};
  if (!calls.length || !calls.every((call) => unconditional(call, use))) return {};
  const [prefixCall] = use.prefixCalls;
  const [versioningCall] = use.versioningCalls;
  const globalPrefix = prefixCall
    ? literalPrefix(prefixCall, scope, atModule)
    : { prefix: '', exclude: [] };
  const versioning = versioningCall ? literalVersioning(versioningCall, scope, atModule) : null;
  if (!globalPrefix || versioning === undefined) return {};
  return {
    globalPrefix,
    ...(versioning ? { versioning } : {}),
    ...(use.handedTo.size ? { handedTo: [...use.handedTo] } : {}),
  };
}

/** The applications declared in each function, by the id of its body. */
function usesByFunction(uses: Map<string, ApplicationUse>): Map<number, ApplicationUse[]> {
  const byFunction = new Map<number, ApplicationUse[]>();
  for (const use of uses.values()) {
    const sharing = byFunction.get(use.functionId);
    if (sharing) sharing.push(use);
    else byFunction.set(use.functionId, [use]);
  }
  return byFunction;
}

/** Mark the applications declared before an exit whose later statements it can skip. */
function recordExit(exit: Node, byFunction: Map<number, ApplicationUse[]>): void {
  for (const use of byFunction.get(visibilityRoot(exit).id) ?? []) {
    if (exit.startIndex > use.declarator.endIndex && skipsRest(exit, use)) use.exited = true;
  }
}

/** Gather all application uses in source order. Each identifier is visited once per file. */
function collectUses(
  root: Node,
  uses: Map<string, ApplicationUse>,
  scope: NestFileScope,
  bindings: LexicalBindings,
  atModule: (identifier: Node) => boolean,
): void {
  if (!uses.size) return;
  const names = new Set([...uses.values()].map((use) => use.name.text));
  const byFunction = usesByFunction(uses);
  for (const reference of root.descendantsOfType([
    'identifier',
    'shorthand_property_identifier',
    'return_statement',
    'throw_statement',
    'break_statement',
    'continue_statement',
  ])) {
    if (reference.type.endsWith('_statement')) {
      recordExit(reference, byFunction);
      continue;
    }
    const name = canonicalTypeScriptName(reference.text);
    if (!names.has(name)) continue;
    const binding = bindings.bindingId(reference, name);
    const use = binding === undefined ? undefined : uses.get(binding);
    if (!use || use.opaque || reference.id === use.name.id) continue;
    if (!use.prefixCalls.length && !use.versioningCalls.length && use.exited) {
      use.opaque = true;
      continue;
    }
    recordUse(reference, use, scope, atModule, use.exited);
  }
}

/**
 * A call and whether it is awaited. tree-sitter reads `await f<T>(x)` as
 * `(await f)<T>(x)`: with type arguments, the call wraps the `await` instead
 * of the reverse, and its callee is the operand of that `await`.
 */
function awaitedCall(call: Node): { callee: Node | null; awaited: Node | undefined } {
  const callee = call.childForFieldName('function');
  if (callee?.type === 'await_expression' && call.childForFieldName('type_arguments')) {
    return { callee: parts(callee)[0] ?? null, awaited: call };
  }
  const outer = unwrapped(call).parent;
  return { callee, awaited: outer?.type === 'await_expression' ? outer : undefined };
}

/** The declarator an awaited value initializes: the `app` of `const app = await …`. */
function initialized(awaited: Node | undefined): Node | undefined {
  if (!awaited) return undefined;
  const declarator = unwrapped(awaited).parent;
  return declarator?.type === 'variable_declarator' ? declarator : undefined;
}

function trackApplication(
  declarator: Node | undefined,
  bindings: LexicalBindings,
  uses: Map<string, ApplicationUse>,
): ApplicationUse | undefined {
  const name = declarator?.childForFieldName('name');
  if (
    !declarator ||
    name?.type !== 'identifier' ||
    name.text !== canonicalTypeScriptName(name.text)
  )
    return undefined;
  const binding = bindings.bindingId(name);
  if (binding === undefined || bindings.ambiguous(binding)) return undefined;
  const existing = uses.get(binding);
  if (existing) {
    existing.opaque = true;
    return undefined;
  }
  const use: ApplicationUse = {
    name,
    declarator,
    functionId: visibilityRoot(name).id,
    prefixCalls: [],
    versioningCalls: [],
    started: false,
    exited: false,
    handedTo: new Set(),
    opaque: false,
  };
  uses.set(binding, use);
  return use;
}

/**
 * The `NestFactory.create(RootModule)` calls of a file. `createMicroservice()`
 * and `createApplicationContext()` build no HTTP application and are not read.
 */
export function extractNestApplications(
  root: Node,
  scope: NestApplicationScope,
  bindings: LexicalBindings,
): NestApplicationFacts[] {
  const atModule = (identifier: Node) =>
    bindings.ownership(identifier, identifier.text, true)?.scope?.kind === 'Module';
  const applications: { root?: NestBaseRef; use?: ApplicationUse }[] = [];
  const uses = new Map<string, ApplicationUse>();
  for (const call of root.descendantsOfType('call_expression')) {
    const { callee, awaited } = awaitedCall(call);
    if (callee?.type !== 'member_expression') continue;
    if (callee.childForFieldName('property')?.text !== 'create') continue;
    const factory = callee.childForFieldName('object');
    if (!factory || !isExport(scope, factory, NEST_CORE, 'NestFactory') || !atModule(factory))
      continue;
    const args = call.childForFieldName('arguments');
    const rootModule = args ? parts(args)[0] : undefined;
    const ref =
      rootModule?.type === 'identifier' && atModule(rootModule)
        ? scope.classRef(rootModule.text)
        : undefined;
    applications.push({
      root: ref,
      use: ref ? trackApplication(initialized(awaited), bindings, uses) : undefined,
    });
  }
  collectUses(root, uses, scope, bindings, atModule);
  return applications.map(({ root: ref, use }) => ({
    ...(ref ? { root: ref } : {}),
    ...(use ? boundMount(use, scope, atModule) : {}),
  }));
}
