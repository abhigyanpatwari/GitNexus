import type Parser from 'tree-sitter';
import { extractStringContent, type SyntaxNode } from '../utils/ast-helpers.js';
import { splitNamespaceUseDeclaration } from '../languages/php/import-decomposer.js';
import { normalizeQualifiedName } from '../utils/qualified-name.js';
import {
  EMPTY_ROUTE_GROUP_CONTEXT,
  expandMiddlewareTokens,
  extendRouteGroupContext,
  inheritedClassController,
  mergeLaravelRouteName,
  mergeLumenRouteName,
  qualifyStringActionController,
  type ComposedRouteGroupContext,
  type PhpRouteReceiverKind,
  type RouteGroupContext,
} from '../languages/php/route-group.js';

export type { RouteGroupContext, PhpRouteReceiverKind } from '../languages/php/route-group.js';

/** Group stack composed per receiver kind: Laravel and Lumen merge `as`/namespace differently. */
type ComposedGroups = Readonly<Record<PhpRouteReceiverKind, ComposedRouteGroupContext>>;

const NO_GROUPS: ComposedGroups = {
  laravel: EMPTY_ROUTE_GROUP_CONTEXT,
  lumen: EMPTY_ROUTE_GROUP_CONTEXT,
};

function extendComposedGroups(parent: ComposedGroups, ctx: RouteGroupContext): ComposedGroups {
  return {
    laravel: extendRouteGroupContext(parent.laravel, ctx, 'laravel'),
    lumen: extendRouteGroupContext(parent.lumen, ctx, 'lumen'),
  };
}

export interface ExtractedRoute {
  filePath: string;
  httpMethod: string;
  routePath: string | null;
  routeName: string | null;
  controllerName: string | null;
  /**
   * The controller class's normalized (dot-joined) fully-qualified name when
   * the routes file disambiguates it — via a `use` import (`use App\…\X;` or
   * `use App\…\X as Y;`) or an inline qualified `::class` reference. Resolved
   * to the same key shape the type registry stores (`normalizeQualifiedName`),
   * so the emitter can `lookupClassByQualifiedName` to disambiguate
   * same-short-name controllers. `null`/undefined when only a bare short name
   * is available — the emitter then falls back to short-name resolution.
   */
  controllerQualifiedName?: string | null;
  methodName: string | null;
  middleware: string[];
  prefix: string | null;
  lineNumber: number;
  /** True when the handler is a string/`uses` action — group namespace applies. */
  stringAction?: boolean;
  stringActionGroupNamespace?: string | null;
  stringActionAbsoluteController?: boolean;
  /** In-file group stack used a leading-`\\` namespace that resets outers. */
  stringActionGroupNamespaceResets?: boolean;
}

/** A short action is a method only if a local or including group supplies its controller. */
export type ExtractedPhpRoute = ExtractedRoute & { bareMethod?: string };

/** HTTP verbs exposed on Lumen's Router (no `any` / `match` / `resource`). */
const LUMEN_HTTP_METHODS = new Set(['get', 'post', 'put', 'patch', 'delete', 'options', 'head']);

const ROUTE_HTTP_METHODS = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'options',
  'any',
  'match',
]);

const ROUTE_RESOURCE_METHODS = new Set(['resource', 'apiResource']);
const RESOURCE_ACTIONS = ['index', 'create', 'store', 'show', 'edit', 'update', 'destroy'];
const API_RESOURCE_ACTIONS = ['index', 'store', 'show', 'update', 'destroy'];

function getMemberObject(node: SyntaxNode): SyntaxNode | null {
  return node.childForFieldName?.('object') ?? node.children?.[0] ?? null;
}

function phpVariableName(node: SyntaxNode | null | undefined): string | null {
  if (node?.type !== 'variable_name') return null;
  return node.children?.find((c: SyntaxNode) => c.type === 'name')?.text ?? null;
}

/** Variables that hold the Lumen application in bootstrap and route files. */
const LUMEN_APP_VARIABLES = new Set(['app', 'this']);

/** `$router`, `$app->router` or `$this->router` — the Lumen router, not any `->router` property. */
function isRouterReceiver(node: SyntaxNode | null | undefined, scope: PhpRouteScope): boolean {
  if (!node) return false;
  if (phpVariableName(node) === 'router') return scope.router;
  if (node.type === 'member_access_expression' && getRouterCallMethodName(node) === 'router') {
    const owner = phpVariableName(getMemberObject(node));
    return owner !== null && LUMEN_APP_VARIABLES.has(owner);
  }
  return false;
}

/** PHP method names are case-insensitive. Property names are not, so `$app->router` stays exact. */
function phpMethodName(node: SyntaxNode): string | null {
  const name = getRouterCallMethodName(node);
  if (name === null) return null;
  const lower = name.toLowerCase();
  // The resource set and action split keep this spelling.
  return lower === 'apiresource' ? 'apiResource' : lower;
}

function isPhpRouterHttpCall(node: SyntaxNode, scope: PhpRouteScope): boolean {
  if (node.type !== 'member_call_expression') return false;
  if (!isRouterReceiver(getMemberObject(node), scope)) return false;
  const method = phpMethodName(node);
  return method !== null && LUMEN_HTTP_METHODS.has(method);
}

/** Check if node is a scoped_call_expression with object 'Route' */
function isRouteStaticCall(node: SyntaxNode, scope: PhpRouteScope): boolean {
  if (node.type !== 'scoped_call_expression') return false;
  const obj = node.childForFieldName('scope') ?? node.children[0];
  const name = obj?.text.toLowerCase();
  const imported = scope.aliases.get(name);
  if (!imported && name === 'route') return true;
  return (
    (imported ?? name)?.replace(/^\\/, '').toLowerCase() === 'illuminate\\support\\facades\\route'
  );
}

/** Get the method name from a scoped_call_expression or member_call_expression */
export function getRouterCallMethodName(node: SyntaxNode): string | null {
  const nameNode =
    node.childForFieldName?.('name') ?? node.children?.find((c: SyntaxNode) => c.type === 'name');
  return nameNode?.text ?? null;
}

/** Get the arguments node from a call expression */
export function getRouterCallArguments(node: SyntaxNode): SyntaxNode | null {
  return node.children?.find((c: SyntaxNode) => c.type === 'arguments') ?? null;
}

/** Find the closure body inside arguments */
export function findRouteGroupClosureBody(argsNode: SyntaxNode | null): SyntaxNode | null {
  if (!argsNode) return null;
  for (const child of argsNode.children ?? []) {
    if (child.type === 'argument') {
      for (const inner of child.children ?? []) {
        if (inner.type === 'anonymous_function' || inner.type === 'arrow_function') {
          return (
            inner.childForFieldName?.('body') ??
            inner.children?.find((c: SyntaxNode) => c.type === 'compound_statement') ??
            null
          );
        }
      }
    }
    if (child.type === 'anonymous_function' || child.type === 'arrow_function') {
      return (
        child.childForFieldName?.('body') ??
        child.children?.find((c: SyntaxNode) => c.type === 'compound_statement') ??
        null
      );
    }
  }
  return null;
}

function callArguments(argsNode: SyntaxNode | null): SyntaxNode[] {
  if (!argsNode) return [];
  const out: SyntaxNode[] = [];
  for (const child of argsNode.children ?? []) {
    if (child.type === 'argument') {
      const inner = child.children?.[0];
      if (inner) out.push(inner);
    } else if (child.isNamed && child.type !== 'comment') {
      out.push(child);
    }
  }
  return out;
}

function firstCallArgument(argsNode: SyntaxNode | null): SyntaxNode | null {
  return callArguments(argsNode)[0] ?? null;
}

/**
 * Value of a leaf the caller knows (e.g. `__DIR__`): a string, `null` for
 * "not a literal", or `undefined` to let the fold handle the node.
 */
export type PhpLiteralLeaf = (node: SyntaxNode) => string | null | undefined;

const CONCAT = Symbol('concat');

/**
 * Fold a literal string or `.`-concatenation of literals; `null` otherwise.
 * Iterative, and keyed by position rather than node identity: tree-sitter
 * wrappers are not stable across reads, so identity-keyed state can miss.
 */
export function foldPhpStringLiteral(
  node: SyntaxNode | null | undefined,
  leaf?: PhpLiteralLeaf,
): string | null {
  if (!node) return null;
  const work: (SyntaxNode | typeof CONCAT)[] = [node];
  const values: (string | null)[] = [];
  while (work.length > 0) {
    const item = work.pop();
    if (item === CONCAT) {
      const right = values.pop() ?? null;
      const left = values.pop() ?? null;
      values.push(left !== null && right !== null ? left + right : null);
      continue;
    }
    const known = leaf?.(item);
    if (known !== undefined) {
      values.push(known);
      continue;
    }
    if (item.type === 'string' || item.type === 'encapsed_string') {
      values.push(readPhpString(item));
    } else if (item.type === 'parenthesized_expression') {
      const inner = item.namedChildren?.find((c: SyntaxNode) => c.type !== 'comment');
      if (inner) work.push(inner);
      else values.push(null);
    } else if (item.type === 'binary_expression') {
      const left = item.childForFieldName?.('left');
      const right = item.childForFieldName?.('right');
      if (item.childForFieldName?.('operator')?.type !== '.' || !left || !right) {
        values.push(null);
      } else {
        work.push(CONCAT, right, left);
      }
    } else {
      values.push(null);
    }
  }
  return values.pop() ?? null;
}

/** First route URI argument: literal string or pure literal concatenation, else null. */
export function extractRouteUriArg(
  argsNode: SyntaxNode | null,
  httpMethod?: string,
): string | null {
  const args = callArguments(argsNode);
  const uriNode = httpMethod === 'match' ? args[1] : args[0];
  return foldPhpStringLiteral(uriNode);
}

/** Extract first string argument from arguments node (legacy call sites). */
function extractFirstStringArg(argsNode: SyntaxNode | null): string | null {
  return extractRouteUriArg(argsNode);
}

function readMiddlewareTokensFromValue(
  val: SyntaxNode | null | undefined,
  kind: PhpRouteReceiverKind,
): string[] {
  if (!val) return [];
  if (val.type === 'string' || val.type === 'encapsed_string') {
    const raw = readPhpString(val);
    if (!raw) return [];
    return kind === 'lumen' ? expandMiddlewareTokens(raw) : [raw];
  }
  if (val.type === 'array_creation_expression') {
    const items: string[] = [];
    for (const el of val.children ?? []) {
      if (el.type !== 'array_element_initializer') continue;
      const str = el.children?.find(
        (c: SyntaxNode) => c.type === 'string' || c.type === 'encapsed_string',
      );
      const raw = str ? readPhpString(str) : null;
      if (!raw) continue;
      items.push(raw);
    }
    return items;
  }
  return [];
}

/** Extract middleware from arguments — handles string or array */
function extractMiddlewareArg(
  argsNode: SyntaxNode | null,
  kind: PhpRouteReceiverKind = 'laravel',
): string[] {
  if (!argsNode) return [];
  const target = firstCallArgument(argsNode);
  if (!target) return [];
  return readMiddlewareTokensFromValue(target, kind);
}

/** Text of `Foo::class` or `\App\Foo::class`, including a qualified prefix. */
function classConstantReferenceText(node: SyntaxNode): string | null {
  const [receiver, constant] = node.namedChildren.filter((child) => child.type !== 'comment');
  if (constant?.text.toLowerCase() !== 'class') return null;
  return receiver?.type === 'name' || receiver?.type === 'qualified_name' ? receiver.text : null;
}

/** Extract Controller::class from arguments */
function extractClassArg(argsNode: SyntaxNode | null): string | null {
  if (!argsNode) return null;
  for (const child of argsNode.children ?? []) {
    const target = child.type === 'argument' ? child.children?.[0] : child;
    if (target?.type === 'class_constant_access_expression') {
      return classConstantReferenceText(target);
    }
  }
  return null;
}

const ENCAPSED_LITERAL_CHILD_TYPES = new Set(['string_content', 'escape_sequence']);

function encapsedStringIsFullyLiteral(node: SyntaxNode): boolean {
  for (const child of node.children ?? []) {
    if (!child.isNamed) continue;
    if (ENCAPSED_LITERAL_CHILD_TYPES.has(child.type)) continue;
    return false;
  }
  return true;
}

const PHP_DOUBLE_QUOTED_SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  n: '\n',
  t: '\t',
  r: '\r',
  v: '\v',
  e: '\x1b',
  f: '\f',
  '\\': '\\',
  $: '$',
  '"': '"',
};

/**
 * Decode one `escape_sequence` node. The grammar only emits escape nodes for
 * sequences the quote style recognizes (single-quoted: `\\` and `\'`); any
 * other backslash stays in `string_content`, matching PHP.
 */
function decodePhpEscapeSequence(esc: string, doubleQuoted: boolean): string {
  const body = esc.slice(1);
  if (!doubleQuoted) return body === '\\' || body === "'" ? body : esc;
  const simple = PHP_DOUBLE_QUOTED_SIMPLE_ESCAPES[body];
  if (simple !== undefined) return simple;
  if (/^[0-7]{1,3}$/.test(body)) return String.fromCharCode(parseInt(body, 8) & 0xff);
  const hex = /^x([0-9A-Fa-f]{1,2})$/.exec(body);
  if (hex) return String.fromCharCode(parseInt(hex[1], 16));
  const unicode = /^u\{([0-9A-Fa-f]+)\}$/.exec(body);
  if (unicode) {
    const codePoint = parseInt(unicode[1], 16);
    if (codePoint <= 0x10ffff) return String.fromCodePoint(codePoint);
  }
  return esc;
}

/** Literal value of a PHP string node; `null` when it interpolates. */
export function readPhpString(node: SyntaxNode | null | undefined): string | null {
  if (!node) return null;
  if (node.type === 'encapsed_string' && !encapsedStringIsFullyLiteral(node)) return null;
  if (node.type === 'string' || node.type === 'encapsed_string') {
    const doubleQuoted = node.type === 'encapsed_string';
    let out = '';
    for (const child of node.children ?? []) {
      if (child.type === 'string_content') out += child.text;
      else if (child.type === 'escape_sequence') {
        out += decodePhpEscapeSequence(child.text, doubleQuoted);
      }
    }
    return out;
  }
  return extractStringContent(node);
}

function routeNameBaseFromPath(routePath: string | null): string | null {
  const base = routePath
    ?.trim()
    .replace(/^\/+|\/+$/g, '')
    .replace(/\//g, '.');
  return base || null;
}

function appendResourceActionName(base: string | null, action: string): string | null {
  if (!base) return null;
  return base.endsWith('.') ? `${base}${action}` : `${base}.${action}`;
}

/**
 * Read the controller class reference out of a `class_constant_access_expression`
 * (the `X::class` node). Returns the simple short name (for short-name fallback)
 * and, when the reference is itself namespace-qualified (`\App\Admin\X::class`),
 * its normalized dot-joined fully-qualified name (for direct disambiguation).
 */
function readControllerClassRef(classAccess: SyntaxNode): {
  simple: string | null;
  qualified: string | null;
} {
  const { name, qualified } = inheritedClassController(classConstantReferenceText(classAccess));
  return { simple: name, qualified };
}

function stringControllerTarget(action: string) {
  const at = action.indexOf('@');
  const controller = at < 0 ? null : action.slice(0, at);
  return {
    controller: controller?.replace(/^\\+/, '') ?? null,
    controllerQualified: null,
    method: at < 0 ? null : action.slice(at + 1),
    bareMethod: at < 0 ? action : null,
    stringAction: true,
    controllerAbsolute: controller?.startsWith('\\') ?? false,
  };
}

function parseAssociativeRouteAction(
  handlerNode: SyntaxNode,
  kind: PhpRouteReceiverKind = 'laravel',
): {
  controller: string | null;
  controllerQualified: string | null;
  method: string | null;
  bareMethod: string | null;
  actionRouteName: string | null;
  actionMiddleware: string[];
  stringAction: boolean;
  controllerAbsolute: boolean;
} | null {
  let uses: string | null = null;
  let actionRouteName: string | null = null;
  const actionMiddleware: string[] = [];
  let keyed = false;
  for (const el of handlerNode.children ?? []) {
    if (el.type !== 'array_element_initializer') continue;
    const children = el.children ?? [];
    const arrowIdx = children.findIndex((c: SyntaxNode) => c.type === '=>');
    if (arrowIdx === -1) continue;
    keyed = true;
    const key = readPhpString(children[arrowIdx - 1]);
    const val = children[arrowIdx + 1];
    if (key === 'uses') {
      uses = val?.type === 'string' || val?.type === 'encapsed_string' ? readPhpString(val) : null;
    } else if (key === 'as') {
      actionRouteName =
        val?.type === 'string' || val?.type === 'encapsed_string' ? readPhpString(val) : null;
    } else if (key === 'middleware') {
      actionMiddleware.push(...readMiddlewareTokensFromValue(val, kind));
    }
  }
  // Positional `[Ctrl::class, 'm']` has no keys. A keyed action without a
  // string `uses` (closure, dynamic value) has no resolvable handler.
  if (!keyed) return null;
  if (!uses) {
    return {
      controller: null,
      controllerQualified: null,
      method: null,
      bareMethod: null,
      actionRouteName,
      actionMiddleware,
      stringAction: false,
      controllerAbsolute: false,
    };
  }
  return { ...stringControllerTarget(uses), actionRouteName, actionMiddleware };
}

/** Extract controller class name from common Laravel handler argument shapes. */
function extractControllerTarget(
  argsNode: SyntaxNode | null,
  kind: PhpRouteReceiverKind = 'laravel',
  httpMethod?: string,
): {
  controller: string | null;
  controllerQualified: string | null;
  method: string | null;
  bareMethod: string | null;
  actionRouteName?: string | null;
  actionMiddleware?: string[];
  stringAction: boolean;
  controllerAbsolute: boolean;
} {
  const none = {
    controller: null,
    controllerQualified: null,
    method: null,
    bareMethod: null,
    stringAction: false,
    controllerAbsolute: false,
  };
  if (!argsNode) return none;

  const args = callArguments(argsNode);
  const handlerIndex = httpMethod === 'match' ? 2 : 1;
  const handlerNode = args[handlerIndex];
  if (!handlerNode) return none;

  if (handlerNode.type === 'anonymous_function' || handlerNode.type === 'arrow_function') {
    return none;
  }

  // Array syntax: [UserController::class, 'index'] or ['uses' => 'Ctrl@method', ...]
  if (handlerNode.type === 'array_creation_expression') {
    const assoc = parseAssociativeRouteAction(handlerNode, kind);
    if (assoc) return assoc;
    let controller: string | null = null;
    let controllerQualified: string | null = null;
    let method: string | null = null;
    const elements: SyntaxNode[] = [];
    for (const el of handlerNode.children ?? []) {
      if (el.type === 'array_element_initializer') elements.push(el);
    }
    const classAccess = elements[0]?.namedChildren.find((child) => child.type !== 'comment');
    if (classAccess?.type === 'class_constant_access_expression') {
      const ref = readControllerClassRef(classAccess);
      controller = ref.simple;
      controllerQualified = ref.qualified;
    }
    if (controller && elements[1]) {
      method = foldPhpStringLiteral(
        elements[1].namedChildren.find((child) => child.type !== 'comment'),
      );
    }
    return {
      controller,
      controllerQualified,
      method,
      bareMethod: null,
      stringAction: false,
      controllerAbsolute: false,
    };
  }

  // String syntax: 'UserController@index'. A bare string such as 'index'
  // becomes a method only when a surrounding Route::controller(...) group
  // supplies the controller class.
  if (handlerNode.type === 'string' || handlerNode.type === 'encapsed_string') {
    const text = readPhpString(handlerNode);
    if (text) return stringControllerTarget(text);
  }

  // Class reference: UserController::class (invokable controller)
  if (handlerNode.type === 'class_constant_access_expression') {
    const ref = readControllerClassRef(handlerNode);
    return {
      controller: ref.simple,
      controllerQualified: ref.qualified,
      method: ref.simple ? '__invoke' : null,
      bareMethod: null,
      stringAction: false,
      controllerAbsolute: false,
    };
  }

  return none;
}

interface ChainedRouteCall {
  isRouteFacade: boolean;
  terminalMethod: string;
  attributes: { method: string; argsNode: SyntaxNode | null }[];
  terminalArgs: SyntaxNode | null;
  node: SyntaxNode;
}

/**
 * Unwrap a chained call like Route::middleware('auth')->prefix('api')->group(fn)
 */
function unwrapRouteChain(node: SyntaxNode, scope: PhpRouteScope): ChainedRouteCall | null {
  if (node.type !== 'member_call_expression') return null;

  const terminalMethod = phpMethodName(node);
  if (!terminalMethod) return null;

  const terminalArgs = getRouterCallArguments(node);
  const attributes: { method: string; argsNode: SyntaxNode | null }[] = [];

  let current = node.children?.[0];

  while (current) {
    if (current.type === 'member_call_expression') {
      const method = phpMethodName(current);
      const args = getRouterCallArguments(current);
      if (method) attributes.unshift({ method, argsNode: args });
      current = current.children?.[0];
    } else if (current.type === 'scoped_call_expression') {
      if (!isRouteStaticCall(current, scope)) return null;

      const method = phpMethodName(current);
      const args = getRouterCallArguments(current);
      if (method) attributes.unshift({ method, argsNode: args });

      return { isRouteFacade: true, terminalMethod, attributes, terminalArgs, node };
    } else {
      break;
    }
  }

  return null;
}

/** Parse Route::group / $router->group array syntax */
export function parseRouteGroupArrayArgs(
  argsNode: SyntaxNode | null,
  kind: PhpRouteReceiverKind = 'laravel',
): RouteGroupContext {
  const ctx: RouteGroupContext = {
    middleware: [],
    prefix: null,
    namePrefix: null,
    controller: null,
    namespace: null,
  };
  if (!argsNode) return ctx;

  for (const child of argsNode.children ?? []) {
    const target = child.type === 'argument' ? child.children?.[0] : child;
    if (target?.type === 'array_creation_expression') {
      for (const el of target.children ?? []) {
        if (el.type !== 'array_element_initializer') continue;
        const children = el.children ?? [];
        const arrowIdx = children.findIndex((c: SyntaxNode) => c.type === '=>');
        if (arrowIdx === -1) continue;
        const key = readPhpString(children[arrowIdx - 1]);
        const val = children[arrowIdx + 1];
        if (key === 'middleware') {
          ctx.middleware.push(...readMiddlewareTokensFromValue(val, kind));
        } else if (key === 'prefix') {
          ctx.prefix = readPhpString(val) ?? null;
        } else if (key === 'as' || key === 'name') {
          ctx.namePrefix = readPhpString(val) ?? null;
        } else if (key === 'controller') {
          if (val?.type === 'class_constant_access_expression') {
            ctx.controller = classConstantReferenceText(val);
          }
        } else if (key === 'namespace') {
          const ns = readPhpString(val);
          if (ns !== null) {
            ctx.namespaceResets = ns.startsWith('\\');
            ctx.namespace = kind === 'lumen' ? ns : ns.replace(/^\\+|\\+$/g, '');
          }
        }
      }
    }
  }
  return ctx;
}

export interface PhpRouteScope {
  /** PHP resolves imported class names case-insensitively. */
  aliases: Map<string, string>;
  /** Route files receive $router implicitly unless a local binding overrides it. */
  router: boolean;
}

function isLumenRouterType(type: SyntaxNode | undefined, scope: PhpRouteScope): boolean {
  if (!type) return false;
  const local = type.text.replace(/^\?/, '').toLowerCase();
  const name = (scope.aliases.get(local) ?? local).replace(/^\\/, '').toLowerCase();
  return name === 'router' || name === 'laravel\\lumen\\routing\\router';
}

/** Both route walks visit siblings in source order. Only a new scope forks their bindings. */
export function visitPhpRouteScope(node: SyntaxNode, scope: PhpRouteScope): PhpRouteScope {
  if (node.type === 'namespace_definition') {
    if (node.childForFieldName('body')) return { ...scope, aliases: new Map() };
    scope.aliases = new Map();
  } else if (node.type === 'namespace_use_declaration') {
    for (const match of splitNamespaceUseDeclaration(node)) {
      if (match['@import.symbol-kind']?.text !== 'type') continue;
      const source = match['@import.source']?.text;
      const local = match['@import.alias']?.text ?? match['@import.name']?.text;
      if (source && local) scope.aliases.set(local.toLowerCase(), source.replace(/^\\/, ''));
    }
  } else if (
    node.type === 'anonymous_function' ||
    node.type === 'arrow_function' ||
    node.type === 'function_definition' ||
    node.type === 'method_declaration'
  ) {
    const param = node
      .childForFieldName('parameters')
      ?.namedChildren.find(
        (child) => phpVariableName(child.childForFieldName('name')) === 'router',
      );
    const type = param?.childForFieldName('type');
    const captures =
      node.type === 'arrow_function' ||
      node.namedChildren.some(
        (child) =>
          child.type === 'anonymous_function_use_clause' &&
          child.namedChildren.some((variable) => phpVariableName(variable) === 'router'),
      );
    return {
      ...scope,
      router: param ? !type || isLumenRouterType(type, scope) : captures && scope.router,
    };
  } else if (
    node.type === 'assignment_expression' &&
    phpVariableName(node.childForFieldName('left')) === 'router'
  ) {
    const value = node.childForFieldName('right');
    scope.router =
      value?.type === 'object_creation_expression'
        ? isLumenRouterType(value.firstNamedChild, scope)
        : isRouterReceiver(value, scope);
  }
  return scope;
}

/** Read a group once for both in-file routes and required route files. */
export function phpRouteGroup(
  node: SyntaxNode,
  scope: PhpRouteScope,
): {
  body: SyntaxNode;
  context: RouteGroupContext;
  kind: PhpRouteReceiverKind;
  scope: PhpRouteScope;
} | null {
  if (node.type !== 'scoped_call_expression' && node.type !== 'member_call_expression') return null;
  if (phpMethodName(node) !== 'group') return null;
  const kind =
    node.type === 'member_call_expression' && isRouterReceiver(getMemberObject(node), scope)
      ? 'lumen'
      : 'laravel';
  const chain = kind === 'laravel' ? unwrapRouteChain(node, scope) : null;
  if (kind === 'laravel' && !chain && !isRouteStaticCall(node, scope)) return null;
  const args = getRouterCallArguments(node);
  const body = findRouteGroupClosureBody(args);
  if (!body?.parent) return null;
  const context = parseRouteGroupArrayArgs(args, kind);
  for (const attr of chain?.attributes ?? []) {
    if (attr.method === 'middleware')
      context.middleware.push(...extractMiddlewareArg(attr.argsNode));
    if (attr.method === 'prefix') context.prefix = extractFirstStringArg(attr.argsNode);
    if (attr.method === 'name' || attr.method === 'as')
      context.namePrefix = extractFirstStringArg(attr.argsNode);
    if (attr.method === 'controller') context.controller = extractClassArg(attr.argsNode);
    if (attr.method === 'namespace') {
      const ns = extractFirstStringArg(attr.argsNode);
      if (ns !== null) {
        context.namespaceResets = ns.startsWith('\\');
        context.namespace = ns.replace(/^\\+|\\+$/g, '');
      }
    }
  }
  return { body, context, kind, scope: visitPhpRouteScope(body.parent, scope) };
}

/**
 * Resolve a route's controller to its normalized fully-qualified name when the
 * routes file disambiguates it: an inline qualified `::class` wins, else the
 * `use`-import alias map for the short/local name, else `null` (the emitter
 * falls back to short-name resolution).
 */
function resolveControllerQualifiedName(
  inlineQualified: string | null,
  controllerName: string | null,
  aliasMap: Map<string, string>,
  groupNamespace: string | null,
  stringAction: boolean,
  controllerAbsolute: boolean,
): string | null {
  if (inlineQualified) return inlineQualified;
  if (!controllerName) return null;
  const imported = aliasMap.get(controllerName.toLowerCase());
  const qualified = imported ? normalizeQualifiedName(imported) : null;
  if (!stringAction) {
    return qualified;
  }
  return qualifyStringActionController(
    controllerName,
    groupNamespace,
    controllerAbsolute,
    qualified,
  );
}

export function extractLaravelRoutes(tree: Parser.Tree, filePath: string): ExtractedPhpRoute[] {
  const routes: ExtractedPhpRoute[] = [];

  function emitRoute(
    httpMethod: string,
    argsNode: SyntaxNode | null,
    lineNumber: number,
    groups: ComposedGroups,
    chainAttrs: { method: string; argsNode: SyntaxNode | null }[],
    receiverKind: PhpRouteReceiverKind,
    useAliasMap: Map<string, string>,
  ) {
    const composed = groups[receiverKind];
    const effective = { ...composed, middleware: [...composed.middleware] };
    let routeName: string | null = null;

    for (const attr of chainAttrs) {
      if (attr.method === 'middleware')
        effective.middleware.push(...extractMiddlewareArg(attr.argsNode, receiverKind));
      if (attr.method === 'prefix') {
        const p = extractFirstStringArg(attr.argsNode);
        if (p) effective.prefix = effective.prefix ? `${effective.prefix}/${p}` : p;
      }
      if (attr.method === 'controller') {
        const cls = extractClassArg(attr.argsNode);
        if (cls) effective.controller = cls;
      }
      if (attr.method === 'name') {
        const seg = extractFirstStringArg(attr.argsNode);
        routeName =
          receiverKind === 'lumen'
            ? mergeLumenRouteName(effective.namePrefix, seg)
            : mergeLaravelRouteName(effective.namePrefix, seg);
      }
    }

    const routePath = extractRouteUriArg(argsNode, httpMethod);

    const target = extractControllerTarget(argsNode, receiverKind, httpMethod);
    const inherited = target.bareMethod ? inheritedClassController(effective.controller) : null;
    const controllerName = target.controller ?? inherited?.name ?? null;
    // A bare action inherits the group controller, which is a class reference.
    // Prefix only controller names supplied by a string action itself.
    const stringAction = target.stringAction && target.controller != null;
    const route = {
      filePath,
      httpMethod,
      routePath,
      controllerName,
      controllerQualifiedName: resolveControllerQualifiedName(
        target.controllerQualified ?? inherited?.qualified ?? null,
        controllerName,
        useAliasMap,
        effective.namespace,
        stringAction,
        target.controllerAbsolute,
      ),
      prefix: effective.prefix,
      lineNumber,
      stringAction,
      stringActionGroupNamespace: stringAction ? effective.namespace : null,
      stringActionGroupNamespaceResets: stringAction ? effective.namespaceResets : false,
      stringActionAbsoluteController: target.controllerAbsolute,
    };
    if (ROUTE_RESOURCE_METHODS.has(httpMethod) && receiverKind === 'laravel') {
      const actions = httpMethod === 'apiResource' ? API_RESOURCE_ACTIONS : RESOURCE_ACTIONS;
      const base =
        routeName ?? mergeLaravelRouteName(effective.namePrefix, routeNameBaseFromPath(routePath));
      for (const action of actions) {
        routes.push({
          ...route,
          routeName: appendResourceActionName(base, action),
          methodName: action,
          middleware: [...effective.middleware],
        });
      }
      return;
    }
    if (target.actionRouteName) routeName = target.actionRouteName;
    if (receiverKind === 'lumen') {
      routeName = mergeLumenRouteName(effective.namePrefix, routeName);
    } else if (target.actionRouteName) {
      routeName = mergeLaravelRouteName(effective.namePrefix, target.actionRouteName);
    }
    routes.push({
      ...route,
      routeName,
      methodName: target.method ?? (effective.controller ? target.bareMethod : null),
      ...(!effective.controller && target.bareMethod ? { bareMethod: target.bareMethod } : {}),
      middleware: effective.middleware.concat(target.actionMiddleware ?? []),
    });
  }

  // Iterative traversal using an explicit stack to avoid V8 call stack overflow
  // on deeply nested ASTs (e.g. Go stdlib, large Grafana components).
  // Each frame tracks the node and the group stack at that depth, already
  // composed, so a group level is joined once instead of once per route.
  interface WalkFrame {
    node: SyntaxNode;
    groupSnapshot: ComposedGroups;
    scope: PhpRouteScope;
  }

  const walkStack: WalkFrame[] = [
    { node: tree.rootNode, groupSnapshot: NO_GROUPS, scope: { aliases: new Map(), router: true } },
  ];

  while (walkStack.length > 0) {
    const { node, groupSnapshot, scope: parent } = walkStack.pop();
    const scope = visitPhpRouteScope(node, parent);
    const group = phpRouteGroup(node, scope);
    if (group) {
      walkStack.push({
        node: group.body,
        groupSnapshot: extendComposedGroups(groupSnapshot, group.context),
        scope: group.scope,
      });
      continue;
    }

    // Case 1: Simple Route::get(...), Route::post(...), etc.
    if (isRouteStaticCall(node, scope)) {
      const method = phpMethodName(node);
      if (method && (ROUTE_HTTP_METHODS.has(method) || ROUTE_RESOURCE_METHODS.has(method))) {
        emitRoute(
          method,
          getRouterCallArguments(node),
          node.startPosition.row,
          groupSnapshot,
          [],
          'laravel',
          scope.aliases,
        );
        continue;
      }
    }

    // Case 2: Fluent chain — Route::middleware(...)->get(...)
    const chain = unwrapRouteChain(node, scope);
    if (chain) {
      if (
        ROUTE_HTTP_METHODS.has(chain.terminalMethod) ||
        ROUTE_RESOURCE_METHODS.has(chain.terminalMethod)
      ) {
        emitRoute(
          chain.terminalMethod,
          chain.terminalArgs,
          node.startPosition.row,
          groupSnapshot,
          chain.attributes,
          'laravel',
          scope.aliases,
        );
        continue;
      }
      const chainedRouteIndex = chain.attributes.findIndex(
        (attr) => ROUTE_HTTP_METHODS.has(attr.method) || ROUTE_RESOURCE_METHODS.has(attr.method),
      );
      if (chainedRouteIndex >= 0) {
        const routeAttr = chain.attributes[chainedRouteIndex];
        const routeAttrs = [
          ...chain.attributes.slice(0, chainedRouteIndex),
          ...chain.attributes.slice(chainedRouteIndex + 1),
          { method: chain.terminalMethod, argsNode: chain.terminalArgs },
        ];
        emitRoute(
          routeAttr.method,
          routeAttr.argsNode,
          node.startPosition.row,
          groupSnapshot,
          routeAttrs,
          'laravel',
          scope.aliases,
        );
        continue;
      }
    }

    if (isPhpRouterHttpCall(node, scope)) {
      const method = phpMethodName(node);
      if (method) {
        emitRoute(
          method,
          getRouterCallArguments(node),
          node.startPosition.row,
          groupSnapshot,
          [],
          'lumen',
          scope.aliases,
        );
      }
      continue;
    }

    // Default: push children in reverse so leftmost is processed first
    const children = node.children ?? [];
    for (let i = children.length - 1; i >= 0; i--) {
      walkStack.push({ node: children[i], groupSnapshot, scope });
    }
  }
  return routes;
}
