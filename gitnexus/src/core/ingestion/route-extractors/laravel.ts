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
  trimRouteNamespace,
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
const RESOURCE_PARAMETERS = ['name', 'controller', 'options'];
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

/** Check if node is a scoped_call_expression with object 'Route' */
function isRouteStaticCall(node: SyntaxNode, scope: PhpRouteScope): boolean {
  if (node.type !== 'scoped_call_expression') return false;
  const obj = node.childForFieldName('scope') ?? node.children[0];
  const name = obj?.text.toLowerCase();
  const imported = scope.aliases.get(name);
  if (!imported && name === 'route') return true;
  return (
    (imported ?? name)?.replace(/^\\/, '').toLowerCase() ===
    String.raw`illuminate\support\facades\route`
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

/** Named arguments can arrive in any order. The value follows the label and comments. */
function argumentValue(node: SyntaxNode): SyntaxNode | undefined {
  if (node.type === 'argument')
    return [...node.namedChildren].reverse().find((part) => part.type !== 'comment');
  return node.isNamed && node.type !== 'comment' ? node : undefined;
}

function callArguments(argsNode: SyntaxNode | null, httpMethod?: string): SyntaxNode[] {
  if (!argsNode) return [];
  const resource = httpMethod && ROUTE_RESOURCE_METHODS.has(httpMethod);
  const out: SyntaxNode[] = [];
  for (const child of argsNode.children ?? []) {
    const value = argumentValue(child);
    if (!value) continue;
    const label =
      resource && child.type === 'argument' ? child.childForFieldName('name')?.text : undefined;
    const index = label ? RESOURCE_PARAMETERS.indexOf(label) : -1;
    if (index < 0) out.push(value);
    else out[index] = value;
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

function pushLiteralOperands(node: SyntaxNode, work: SyntaxNode[]): boolean {
  if (node.type === 'parenthesized_expression') {
    const inner = node.namedChildren?.find((child) => child.type !== 'comment');
    if (!inner) return false;
    work.push(inner);
    return true;
  }
  if (node.type !== 'binary_expression' || node.childForFieldName?.('operator')?.type !== '.') {
    return false;
  }
  const left = node.childForFieldName?.('left');
  const right = node.childForFieldName?.('right');
  if (!left || !right) return false;
  work.push(right, left);
  return true;
}

function literalString(node: SyntaxNode | null | undefined): string | null {
  return node?.type === 'string' || node?.type === 'encapsed_string' ? readPhpString(node) : null;
}

/** Visit concatenation leaves left to right without recursing or comparing node identities. */
export function foldPhpStringLiteral(
  node: SyntaxNode | null | undefined,
  leaf?: PhpLiteralLeaf,
): string | null {
  if (!node) return null;
  const work = [node];
  const parts: Buffer[] = [];
  while (work.length > 0) {
    const item = work.pop();
    const known = leaf?.(item);
    if (known === null) return null;
    if (known !== undefined) {
      parts.push(Buffer.from(known));
      continue;
    }
    if (pushLiteralOperands(item, work)) continue;
    if (item.type === 'encapsed_string' && encapsedStringIsFullyLiteral(item)) {
      phpStringParts(item).forEach((part) => parts.push(part));
      continue;
    }
    const value = literalString(item);
    if (value === null) return null;
    parts.push(Buffer.from(value));
  }
  return decodePhpBytes(parts);
}

/** First route URI argument: literal string or pure literal concatenation, else null. */
export function extractRouteUriArg(
  argsNode: SyntaxNode | null,
  httpMethod?: string,
): string | null {
  const args = callArguments(argsNode, httpMethod);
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
  if (val?.type !== 'array_creation_expression') {
    const raw = literalString(val);
    if (!raw) return [];
    return kind === 'lumen' ? expandMiddlewareTokens(raw) : [raw];
  }
  const items: string[] = [];
  for (const el of val.children ?? []) {
    if (el.type !== 'array_element_initializer') continue;
    const str = el.children?.find(
      (child) => child.type === 'string' || child.type === 'encapsed_string',
    );
    const raw = readPhpString(str);
    if (raw) items.push(raw);
  }
  return items;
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
  if (/^[0-7]{1,3}$/.test(body)) return String.fromCodePoint(Number.parseInt(body, 8) & 0xff);
  const hex = /^x([0-9A-Fa-f]{1,2})$/.exec(body);
  if (hex) return String.fromCodePoint(Number.parseInt(hex[1], 16));
  const unicode = /^u\{([0-9A-Fa-f]+)\}$/.exec(body);
  if (unicode) {
    const codePoint = Number.parseInt(unicode[1], 16);
    if (codePoint <= 0x10ffff) return String.fromCodePoint(codePoint);
  }
  return esc;
}

// Hex and octal escapes denote bytes. Decode the whole path together so
// adjacent escapes can form a single UTF-8 character.
function phpStringParts(node: SyntaxNode): Buffer[] {
  return node.namedChildren.map((part) => {
    if (part.type === 'string_content') return Buffer.from(part.text);
    if (part.type !== 'escape_sequence') return Buffer.from('{param}');
    const byte = /^\\(?:x[\da-fA-F]{1,2}|[0-7]{1,3})$/.test(part.text);
    return Buffer.from(decodePhpEscapeSequence(part.text, true), byte ? 'latin1' : 'utf8');
  });
}

function decodePhpBytes(parts: Buffer[]): string | null {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(parts));
  } catch {
    return null;
  }
}

export function readInterpolatedPath(node: SyntaxNode): string | null {
  return decodePhpBytes(phpStringParts(node));
}

/** Literal value of a PHP string node; `null` when it interpolates. */
export function readPhpString(node: SyntaxNode | null | undefined): string | null {
  if (!node) return null;
  if (node.type === 'encapsed_string') {
    return encapsedStringIsFullyLiteral(node) ? readInterpolatedPath(node) : null;
  }
  if (node.type === 'string') {
    let out = '';
    for (const child of node.children ?? []) {
      if (child.type === 'string_content') out += child.text;
      else if (child.type === 'escape_sequence') out += decodePhpEscapeSequence(child.text, false);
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

/** PHP array entries have a value and an optional key, with comments on either side of =>. */
function* routeArrayEntries(array: SyntaxNode) {
  for (const element of array.namedChildren) {
    if (element.type !== 'array_element_initializer') continue;
    const [first, second] = element.namedChildren.filter((part) => part.type !== 'comment');
    if (first) yield { key: second ? first : undefined, value: second ?? first };
  }
}

/** PHP treats a decimal string key such as '0' as the corresponding integer. */
function resourceActionKey(key: SyntaxNode): number | string | null {
  const numeric = key.type === 'integer' || key.type === 'unary_op_expression';
  const value = numeric ? key.text : literalString(key);
  if (value === null) return null;
  if (!numeric && !/^(0|-?[1-9]\d*)$/.test(value)) return value;
  // Number reads PHP's 0x, 0b and 0o prefixes. A bare leading zero is octal only in PHP.
  if (/^-?0\d/.test(value)) return null;
  const index = Number(value);
  return Number.isSafeInteger(index) ? index : null;
}

/** PendingResourceRegistration uses the first array alone, or all arguments for scalars. */
function resourceActionList(values: SyntaxNode[]): string[] | null {
  const [first] = values;
  if (!first || first.hasError) return null;
  if (first.type !== 'array_creation_expression') {
    const names = values.map(literalString);
    return names.every((name) => name !== null) ? names : null;
  }

  // Explicit keys can replace earlier values, including implicit integer keys.
  const actions = new Map<string | number, string>();
  let next = 0;
  for (const { key, value } of routeArrayEntries(first)) {
    const action = literalString(value);
    const index = key ? resourceActionKey(key) : next;
    if (action === null || index === null) return null;
    if (typeof index === 'number') next = Math.max(next, index + 1);
    actions.set(index, action);
  }
  return [...actions.values()];
}

/** Only an absent `only` gets the API default. A dynamic value (null) may include any action. */
type ResourceFilters = { only?: string[] | null; except?: string[] | null };

function resourceFilters(options: SyntaxNode | undefined): ResourceFilters {
  if (!options) return {};
  if (options.type !== 'array_creation_expression' || options.hasError) {
    return { only: null, except: null };
  }
  const filters: ResourceFilters = {};
  for (const { key, value } of routeArrayEntries(options)) {
    if (key ? typeof resourceActionKey(key) === 'number' : value.type !== 'variadic_unpacking')
      continue;
    const name = literalString(key);
    if (name === null) {
      // An unpack or computed key may overwrite either filter. Later literal writes still win.
      filters.only = null;
      filters.except = null;
    } else if (name === 'only' || name === 'except') {
      filters[name] = resourceActionList([value]);
    }
  }
  return filters;
}

function resourceActions(
  httpMethod: string,
  options: SyntaxNode | undefined,
  attributes: ChainedRouteCall['attributes'],
): string[] {
  const filters = resourceFilters(options);
  // Router::apiResource subtracts the original exclusions before chained setters run.
  if (httpMethod === 'apiResource' && filters.only === undefined) {
    filters.only = API_RESOURCE_ACTIONS.filter((action) => !filters.except?.includes(action));
  }
  for (const { method, argsNode } of attributes) {
    if (method === 'only' || method === 'except') {
      filters[method] = resourceActionList(callArguments(argsNode));
    }
  }
  const { only, except } = filters;
  return RESOURCE_ACTIONS.filter(
    (action) => (!only || only.includes(action)) && !except?.includes(action),
  );
}

/** Include unrecognised keys so a keyed action never looks like a positional pair. */
function* keyedRouteOptions(array: SyntaxNode) {
  for (const { key, value } of routeArrayEntries(array)) {
    if (key) yield { key: readPhpString(key), value };
  }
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
  for (const { key, value } of keyedRouteOptions(handlerNode)) {
    keyed = true;
    if (key === 'uses') uses = literalString(value);
    else if (key === 'as') actionRouteName = literalString(value);
    else if (key === 'middleware')
      actionMiddleware.push(...readMiddlewareTokensFromValue(value, kind));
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

/** Positional [UserController::class, 'index'] handler. */
function positionalControllerTarget(handlerNode: SyntaxNode) {
  const elements = (handlerNode.children ?? []).filter(
    (child) => child.type === 'array_element_initializer',
  );
  const classAccess = elements[0]?.namedChildren.find((child) => child.type !== 'comment');
  const ref =
    classAccess?.type === 'class_constant_access_expression'
      ? readControllerClassRef(classAccess)
      : null;
  const method =
    ref?.simple && elements[1]
      ? foldPhpStringLiteral(elements[1].namedChildren.find((child) => child.type !== 'comment'))
      : null;
  return {
    controller: ref?.simple ?? null,
    controllerQualified: ref?.qualified ?? null,
    method,
    bareMethod: null,
    stringAction: false,
    controllerAbsolute: false,
  };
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

  const args = callArguments(argsNode, httpMethod);
  const handlerIndex = httpMethod === 'match' ? 2 : 1;
  const handlerNode = args[handlerIndex];
  if (!handlerNode) return none;

  if (handlerNode.type === 'anonymous_function' || handlerNode.type === 'arrow_function') {
    return none;
  }

  // Array syntax: [UserController::class, 'index'] or ['uses' => 'Ctrl@method', ...]
  if (handlerNode.type === 'array_creation_expression') {
    return (
      parseAssociativeRouteAction(handlerNode, kind) ?? positionalControllerTarget(handlerNode)
    );
  }

  // String syntax: 'UserController@index'. A bare string such as 'index'
  // becomes a method only when a surrounding Route::controller(...) group
  // supplies the controller class.
  const text = literalString(handlerNode);
  if (text) return stringControllerTarget(text);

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
  while (current?.type === 'member_call_expression') {
    const method = phpMethodName(current);
    if (method) attributes.unshift({ method, argsNode: getRouterCallArguments(current) });
    current = current.children?.[0];
  }
  if (!current || !isRouteStaticCall(current, scope)) return null;
  const method = phpMethodName(current);
  if (method) attributes.unshift({ method, argsNode: getRouterCallArguments(current) });
  return { isRouteFacade: true, terminalMethod, attributes, terminalArgs, node };
}

function setGroupNamespace(
  ctx: RouteGroupContext,
  value: string | null,
  kind: PhpRouteReceiverKind,
) {
  if (value === null) return;
  ctx.namespaceResets = value.startsWith('\\');
  ctx.namespace = kind === 'lumen' ? value : trimRouteNamespace(value);
}

function applyGroupOption(
  ctx: RouteGroupContext,
  key: string | null,
  value: SyntaxNode | undefined,
  kind: PhpRouteReceiverKind,
) {
  switch (key) {
    case 'middleware':
      ctx.middleware.push(...readMiddlewareTokensFromValue(value, kind));
      break;
    case 'prefix':
      ctx.prefix = readPhpString(value);
      break;
    case 'as':
    case 'name':
      ctx.namePrefix = readPhpString(value);
      break;
    case 'controller':
      if (value?.type === 'class_constant_access_expression') {
        ctx.controller = classConstantReferenceText(value);
      }
      break;
    case 'namespace':
      setGroupNamespace(ctx, readPhpString(value), kind);
      break;
  }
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
    if (target?.type !== 'array_creation_expression') continue;
    for (const { key, value } of keyedRouteOptions(target)) {
      applyGroupOption(ctx, key, value, kind);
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
  return name === 'router' || name === String.raw`laravel\lumen\routing\router`;
}

function functionRouteScope(node: SyntaxNode, scope: PhpRouteScope): PhpRouteScope {
  const param = node
    .childForFieldName('parameters')
    ?.namedChildren.find((child) => phpVariableName(child.childForFieldName('name')) === 'router');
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
}

function importRouteAliases(node: SyntaxNode, scope: PhpRouteScope): void {
  for (const match of splitNamespaceUseDeclaration(node)) {
    if (match['@import.symbol-kind']?.text !== 'type') continue;
    const source = match['@import.source']?.text;
    const local = match['@import.alias']?.text ?? match['@import.name']?.text;
    if (source && local) scope.aliases.set(local.toLowerCase(), source.replace(/^\\/, ''));
  }
}

/** Both route walks visit siblings in source order. Only a new scope forks their bindings. */
export function visitPhpRouteScope(node: SyntaxNode, scope: PhpRouteScope): PhpRouteScope {
  if (node.type === 'namespace_definition') {
    if (node.childForFieldName('body')) return { ...scope, aliases: new Map() };
    scope.aliases = new Map();
  } else if (node.type === 'namespace_use_declaration') {
    importRouteAliases(node, scope);
  } else if (
    node.type === 'anonymous_function' ||
    node.type === 'arrow_function' ||
    node.type === 'function_definition' ||
    node.type === 'method_declaration'
  ) {
    return functionRouteScope(node, scope);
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

function applyGroupChain(context: RouteGroupContext, attributes: ChainedRouteCall['attributes']) {
  for (const attr of attributes) {
    if (attr.method === 'middleware')
      context.middleware.push(...extractMiddlewareArg(attr.argsNode));
    if (attr.method === 'prefix') context.prefix = extractFirstStringArg(attr.argsNode);
    if (attr.method === 'name' || attr.method === 'as')
      context.namePrefix = extractFirstStringArg(attr.argsNode);
    if (attr.method === 'controller') context.controller = extractClassArg(attr.argsNode);
    if (attr.method === 'namespace') {
      setGroupNamespace(context, extractFirstStringArg(attr.argsNode), 'laravel');
    }
  }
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
  if (chain) applyGroupChain(context, chain.attributes);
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

function isLaravelRouteMethod(method: string): boolean {
  return ROUTE_HTTP_METHODS.has(method) || ROUTE_RESOURCE_METHODS.has(method);
}

interface RouteCall {
  method: string;
  argsNode: SyntaxNode | null;
  attributes: ChainedRouteCall['attributes'];
  kind: PhpRouteReceiverKind;
}

/** The HTTP verb can end a fluent chain or be followed by route attributes. */
function chainedRouteCall(chain: ChainedRouteCall): RouteCall | null {
  const { terminalMethod, terminalArgs, attributes } = chain;
  if (isLaravelRouteMethod(terminalMethod)) {
    return { method: terminalMethod, argsNode: terminalArgs, attributes, kind: 'laravel' };
  }
  const index = attributes.findIndex((attr) => isLaravelRouteMethod(attr.method));
  if (index < 0) return null;
  return {
    ...attributes[index],
    attributes: [
      ...attributes.slice(0, index),
      ...attributes.slice(index + 1),
      { method: terminalMethod, argsNode: terminalArgs },
    ],
    kind: 'laravel',
  };
}

function routeCall(node: SyntaxNode, scope: PhpRouteScope): RouteCall | null {
  if (isRouteStaticCall(node, scope)) {
    const method = phpMethodName(node);
    if (!method || !isLaravelRouteMethod(method)) return null;
    return { method, argsNode: getRouterCallArguments(node), attributes: [], kind: 'laravel' };
  }
  if (node.type !== 'member_call_expression') return null;
  const chain = unwrapRouteChain(node, scope);
  if (chain) return chainedRouteCall(chain);
  if (!isRouterReceiver(getMemberObject(node), scope)) return null;
  const method = phpMethodName(node);
  if (!method || !LUMEN_HTTP_METHODS.has(method)) return null;
  return { method, argsNode: getRouterCallArguments(node), attributes: [], kind: 'lumen' };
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
      const options = callArguments(argsNode, httpMethod)[2];
      const actions = resourceActions(httpMethod, options, chainAttrs);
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

    const call = routeCall(node, scope);
    if (call) {
      emitRoute(
        call.method,
        call.argsNode,
        node.startPosition.row,
        groupSnapshot,
        call.attributes,
        call.kind,
        scope.aliases,
      );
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
