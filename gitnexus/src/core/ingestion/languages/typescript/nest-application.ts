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
 * `app.enableVersioning()` records no prefix either. URI versioning puts a
 * version between the prefix and the controller path; until that segment is
 * modelled, a prefixed URL without it would be one the application does not
 * serve.
 */

import type Parser from 'tree-sitter';
import { plainString, propertyName } from '../../route-extractors/data-route-table.js';
import {
  LEXICAL_FUNCTION_TYPES,
  TRANSPARENT_EXPRESSION_TYPES,
  type LexicalBindings,
} from '../../route-extractors/lexical-bindings.js';
import type {
  NestApplicationFacts,
  NestGlobalPrefix,
  NestModuleFacts,
  NestPrefixExclusion,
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

/** The named children of a node that are not comments. */
const parts = (node: Node): Node[] => node.namedChildren.filter((c) => c.type !== 'comment');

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
    const name = key && propertyName(key);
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

/**
 * The classes one array of `@Module()` names, and whether it registers module
 * paths. An element that is not a plain class name is skipped: it hides the
 * classes it stands for, and the routes of a controller no list reaches stay
 * where they are.
 */
function listedClasses(list: Node | undefined, scope: NestFileScope) {
  const refs: NestBaseRef[] = [];
  let routed = false;
  if (list?.type !== 'array') return { refs, routed };
  for (const element of parts(list)) {
    const listed = listedElement(element, scope);
    if (listed === MODULE_PATHS) routed = true;
    const ref = listed && listed !== MODULE_PATHS ? scope.classRef(listed.text) : undefined;
    if (ref) refs.push(ref);
  }
  return { refs, routed };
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
    if (!values) return undefined;
    const imports = listedClasses(values.get('imports'), scope);
    return {
      controllers: listedClasses(values.get('controllers'), scope).refs,
      imports: imports.refs,
      ...(imports.routed ? { routed: true as const } : {}),
    };
  }
  return undefined;
}

/** `RequestMethod.GET` → `GET`; `RequestMethod.ALL` → every method. */
function requestMethod(node: Node, scope: NestFileScope): { method?: string } | undefined {
  if (node.type !== 'member_expression') return undefined;
  if (!isExport(scope, node.childForFieldName('object'), NEST_COMMON, 'RequestMethod'))
    return undefined;
  const member = node.childForFieldName('property');
  if (member?.type !== 'property_identifier') return undefined;
  return member.text === 'ALL' ? {} : { method: member.text };
}

/** One element of `exclude`: a path, or `{ path, method }`. */
function exclusion(node: Node, scope: NestFileScope): NestPrefixExclusion | undefined {
  const path = plainString(node);
  if (path !== null) return { path };
  const entry = literalObject(node);
  // A `version` on the entry narrows it to one version of the route; see the header.
  if (entry?.size !== 2) return undefined;
  const entryPath = entry.get('path');
  const entryMethod = entry.get('method');
  const literal = entryPath && plainString(entryPath);
  const method = entryMethod && requestMethod(entryMethod, scope);
  return literal == null || !method ? undefined : { path: literal, ...method };
}

/** The arguments of one `setGlobalPrefix()` call, when every part of them is a literal. */
function literalPrefix(call: Node, scope: NestFileScope): NestGlobalPrefix | undefined {
  const args = call.childForFieldName('arguments');
  const [first, second] = args ? parts(args) : [];
  const prefix = first && plainString(first);
  if (prefix == null) return undefined;
  if (second === undefined) return { prefix, exclude: [] };
  const options = literalObject(second);
  if (!options || [...options.keys()].some((key) => key !== 'exclude')) return undefined;
  const list = options.get('exclude');
  if (list === undefined) return { prefix, exclude: [] };
  if (list.type !== 'array') return undefined;
  const exclude: NestPrefixExclusion[] = [];
  for (const element of parts(list)) {
    const entry = exclusion(element, scope);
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
  /** `setGlobalPrefix()` calls made on the binding itself. */
  readonly prefixCalls: Node[];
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

/** A member read off the binding, `app.x`, called or not. */
function recordMember(access: Node, use: ApplicationUse): void {
  const member = access.childForFieldName('property')?.text ?? '';
  if (!PREFIX_AFFECTING.has(member)) return;
  const call = access.parent;
  const called =
    call?.type === 'call_expression' && call.childForFieldName('function')?.id === access.id;
  if (called && member === 'setGlobalPrefix') use.prefixCalls.push(call);
  // `enableVersioning()`, or either method taken without being called here.
  else use.opaque = true;
}

/** The binding passed as an argument: to an imported callee, or to code of this file. */
function recordArgument(
  args: Node,
  use: ApplicationUse,
  scope: NestFileScope,
  atModule: (identifier: Node) => boolean,
): void {
  const root = calleeRoot(calleeOf(args.parent));
  const imported = root && atModule(root) ? scope.imports.get(root.text) : undefined;
  if (imported) use.handedTo.add(imported.source);
  else use.opaque = true;
}

/** Classify one reference to the application binding. */
function recordUse(
  reference: Node,
  use: ApplicationUse,
  scope: NestFileScope,
  atModule: (identifier: Node) => boolean,
): void {
  const value = unwrapped(reference);
  const parent = value.parent;
  if (parent?.type === 'member_expression' && parent.childForFieldName('object')?.id === value.id) {
    recordMember(parent, use);
  } else if (parent?.type === 'arguments') {
    recordArgument(parent, use, scope, atModule);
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

/**
 * The prefix one application binding ends up with, when its uses prove one.
 * `declarator` is the `variable_declarator` the `await NestFactory.create()`
 * initializes.
 */
function boundPrefix(
  declarator: Node,
  scope: NestFileScope,
  bindings: LexicalBindings,
  atModule: (identifier: Node) => boolean,
): Pick<NestApplicationFacts, 'globalPrefix' | 'handedTo'> {
  const name = declarator.childForFieldName('name');
  const declaration = declarator.parent;
  const block = declaration?.parent;
  if (name?.type !== 'identifier' || !declaration || !block) return {};
  const binding = bindings.bindingId(name);
  if (binding === undefined || bindings.ambiguous(binding)) return {};

  const use: ApplicationUse = { prefixCalls: [], handedTo: new Set(), opaque: false };
  const references = visibilityRoot(declarator).descendantsOfType([
    'identifier',
    'shorthand_property_identifier',
  ]);
  for (const reference of references) {
    if (reference.text !== name.text || reference.id === name.id) continue;
    if (bindings.bindingId(reference, name.text, true) !== binding) continue;
    recordUse(reference, use, scope, atModule);
    if (use.opaque || use.prefixCalls.length > 1) return {};
  }
  const [call] = use.prefixCalls;
  if (call === undefined) return {};
  // One statement of the declaring block: it runs once, unconditionally. A use
  // above the declaration is not a reference to the binding, so it is below.
  const statement = call.parent;
  if (statement?.type !== 'expression_statement' || statement.parent?.id !== block.id) return {};
  const globalPrefix = literalPrefix(call, scope);
  if (!globalPrefix) return {};
  return { globalPrefix, ...(use.handedTo.size ? { handedTo: [...use.handedTo] } : {}) };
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

/**
 * The `NestFactory.create(RootModule)` calls of a file. `createMicroservice()`
 * and `createApplicationContext()` build no HTTP application and are not read.
 */
export function extractNestApplications(
  root: Node,
  scope: NestFileScope,
  bindings: LexicalBindings,
): NestApplicationFacts[] {
  const atModule = (identifier: Node) =>
    bindings.ownership(identifier, identifier.text, true)?.scope?.kind === 'Module';
  const out: NestApplicationFacts[] = [];
  for (const call of root.descendantsOfType('call_expression')) {
    const { callee, awaited } = awaitedCall(call);
    if (callee?.type !== 'member_expression') continue;
    if (callee.childForFieldName('property')?.text !== 'create') continue;
    const factory = callee.childForFieldName('object');
    if (!factory || !isExport(scope, factory, NEST_CORE, 'NestFactory') || !atModule(factory))
      continue;
    const args = call.childForFieldName('arguments');
    const rootModule = args ? parts(args)[0] : undefined;
    if (rootModule?.type !== 'identifier' || !atModule(rootModule)) continue;
    const ref = scope.classRef(rootModule.text);
    if (!ref) continue;
    const declarator = initialized(awaited);
    out.push({
      root: ref,
      ...(declarator ? boundPrefix(declarator, scope, bindings, atModule) : {}),
    });
  }
  return out;
}
