import Parser from 'tree-sitter';
import { unquoteLiteral } from '../tree-sitter-scanner.js';

// ─── Statically-resolvable consumer path + builder verb-walk helpers ──────
// RestTemplate calls increasingly pass a non-literal path argument that is
// still statically derivable — `URI.create("/x")` or a `UriComponentsBuilder`
// fluent chain. These helpers resolve those shapes to a literal path; a
// genuinely dynamic argument (a variable, a non-`URI`/`UriComponentsBuilder`
// call) resolves to null and the call site is skipped. This module also owns
// the OkHttp / Java-HttpClient builder verb-walks (`inferOkHttpMethod` /
// `inferHttpClientMethod`), which recover the request verb by walking UP the
// fluent chain from the matched `.url(...)` / `.uri(...)` call. Extracted from
// java.ts (#2268) so that plugin stays under ~1000 lines; the `methodInvocation*`
// primitives + `firstLiteralArgument` are module-internal (shared by the path
// resolvers and the verb-walks), while the path resolver and the two verb-walks
// are java.ts's only entry points here.

function methodInvocationName(node: Parser.SyntaxNode): string | null {
  return node.type === 'method_invocation' ? (node.childForFieldName('name')?.text ?? null) : null;
}

function methodInvocationObject(node: Parser.SyntaxNode): Parser.SyntaxNode | null {
  return node.type === 'method_invocation' ? node.childForFieldName('object') : null;
}

function methodInvocationArguments(node: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const argsNode = node.type === 'method_invocation' ? node.childForFieldName('arguments') : null;
  return argsNode?.namedChildren ?? [];
}

function firstLiteralArgument(node: Parser.SyntaxNode): string | null {
  const first = methodInvocationArguments(node)[0];
  return first?.type === 'string_literal' ? unquoteLiteral(first.text) : null;
}

export type JavaArgResolver = (node: Parser.SyntaxNode) => string | null;

function literalArgument(node: Parser.SyntaxNode): string | null {
  return node.type === 'string_literal' ? unquoteLiteral(node.text) : null;
}

function resolveFirstArg(node: Parser.SyntaxNode, resolveArg?: JavaArgResolver): string | null {
  const first = methodInvocationArguments(node)[0];
  return first ? (resolveArg ?? literalArgument)(first) : null;
}

/** Resolve a `URI.create(...)` call to its path; null otherwise. */
export function extractUriCreatePath(
  node: Parser.SyntaxNode,
  resolveArg?: JavaArgResolver,
): string | null {
  if (node.type !== 'method_invocation') return null;
  if (methodInvocationObject(node)?.text !== 'URI' || methodInvocationName(node) !== 'create')
    return null;
  return resolveFirstArg(node, resolveArg);
}

// Join a builder base with a sub-path using exactly one separating slash. This
// is intentionally NOT the shared `joinPath`: `joinPath` force-prepends `/`,
// whereas `appendPath` must preserve an absolute/host base (`fromHttpUrl`
// "https://host/api") so the host survives until `normalizeConsumerPath` strips
// it downstream. Do not unify the two.
function joinPathSegments(base: string, subPath: string): string {
  // Trim by index: a trailing-slash regex retries from every slash in a long run.
  let end = base.length;
  while (end > 0 && base[end - 1] === '/') end--;
  return `${base.slice(0, end)}/${subPath.replace(/^\/+/, '')}`;
}

function appendPath(base: string, subPath: string): string {
  if (!base) return subPath.startsWith('/') ? subPath : `/${subPath}`;
  if (!subPath) return base;
  return joinPathSegments(base, subPath);
}

const MAX_BUILDER_DEPTH = 100;

const QUERY_METHODS = new Set([
  'query',
  'queryParam',
  'queryParams',
  'replaceQuery',
  'replaceQueryParam',
  'replaceQueryParams',
]);

function extendBuilderPath(
  base: string,
  node: Parser.SyntaxNode,
  resolveArg: JavaArgResolver = literalArgument,
): string | null {
  if (methodInvocationName(node) === 'path') {
    const subPath = resolveFirstArg(node, resolveArg);
    if (subPath === null) return null;
    return (base + subPath).replace(/(?<!:)\/{2,}/g, '/');
  }
  let path = base;
  for (const arg of methodInvocationArguments(node)) {
    const segment = resolveArg(arg);
    if (segment === null || !segmentKeepsItsShape(segment, false)) return null;
    path = appendPath(path, segment);
  }
  return path;
}

/**
 * Whether a path-segment argument contributes exactly the text it is written with. A segment API
 * keeps a slash inside one segment and encodes `/`, `?`, `#` and `%` (or leaves the builder to
 * encode them later), and which of the two a builder does is not decided by the source, so such a
 * segment gives no path rather than a wrong one. A multi-segment method (`addPathSegments`) takes
 * its slashes as separators, and a backslash is one there too.
 */
function segmentKeepsItsShape(segment: string, separatesSegments: boolean): boolean {
  return !(separatesSegments ? /[?#%\\]/ : /[/?#%\\]/).test(segment);
}

function uriBuilderSeed(node: Parser.SyntaxNode, resolveArg?: JavaArgResolver): string | null {
  const name = methodInvocationName(node);
  if (name === 'fromUri') return resolveFirstArg(node, resolveArg ?? extractUriCreatePath);
  if (name === 'fromPath' || name === 'fromUriString' || name === 'fromHttpUrl') {
    return resolveFirstArg(node, resolveArg);
  }
  return null;
}

/** Resolve a `UriComponentsBuilder` fluent chain to its path. */
function extractUriComponentsBuilderPath(
  node: Parser.SyntaxNode,
  depth = 0,
  resolveArg?: JavaArgResolver,
): string | null {
  if (depth > MAX_BUILDER_DEPTH) return null;
  const objectNode = methodInvocationObject(node);
  if (!objectNode) return null;
  if (objectNode.text === 'UriComponentsBuilder') {
    return uriBuilderSeed(node, resolveArg)?.split('?')[0] ?? null;
  }
  const name = methodInvocationName(node);
  if (name === 'path' || name === 'pathSegment') {
    const base = extractUriComponentsBuilderPath(objectNode, depth + 1, resolveArg);
    return base === null ? null : extendBuilderPath(base, node, resolveArg);
  }
  if (
    QUERY_METHODS.has(name) ||
    ['build', 'buildAndExpand', 'toUriString', 'toUri', 'encode'].includes(name)
  ) {
    return extractUriComponentsBuilderPath(objectNode, depth + 1, resolveArg);
  }
  return null;
}

const NESTED_RETURN_SCOPES = new Set([
  'lambda_expression',
  'method_declaration',
  'constructor_declaration',
]);

/** Reads every outer return and declines when another statement may change its builder. */
function lambdaResults(body: Parser.SyntaxNode, parameter: string): Parser.SyntaxNode[] {
  if (body.type !== 'block') return [body];
  const values: Parser.SyntaxNode[] = [];
  const pending = [body];
  for (let node = pending.pop(); node; node = pending.pop()) {
    if (node.type === 'return_statement') {
      values.push(...node.namedChildren.filter((child) => !child.isExtra));
      continue;
    }
    if (node.type === 'identifier' && node.text === parameter) return [];
    if (NESTED_RETURN_SCOPES.has(node.type)) {
      if (node.descendantsOfType('identifier').some((child) => child.text === parameter)) return [];
      continue;
    }
    for (const child of node.namedChildren) pending.push(child);
  }
  return values;
}

/**
 * Resolve a WebClient `uriBuilder -> uriBuilder.path("/api/users/{id}")...build(...)`
 * lambda expression to its path.
 */
export function extractWebClientUriBuilderLambdaPath(
  node: Parser.SyntaxNode,
  resolveArg?: JavaArgResolver,
): string | null {
  if (node.type !== 'lambda_expression') return null;
  const paramsNode = node.childForFieldName('parameters');
  let paramName: string | null = null;
  if (paramsNode?.type === 'identifier') {
    paramName = paramsNode.text;
  } else if (
    paramsNode?.type === 'formal_parameters' ||
    paramsNode?.type === 'inferred_parameters'
  ) {
    const first = paramsNode.namedChildren[0];
    if (first?.type === 'identifier') paramName = first.text;
    else if (first?.type === 'formal_parameter') {
      paramName = first.childForFieldName('name')?.text ?? null;
    }
  }
  if (!paramName) return null;

  const body = node.childForFieldName('body');
  if (!body) return null;

  const walkBuilder = (expr: Parser.SyntaxNode, depth = 0): string | null => {
    if (depth > MAX_BUILDER_DEPTH) return null;
    if (expr.type === 'identifier' && expr.text === paramName) return '';
    if (expr.type !== 'method_invocation') return null;
    const name = methodInvocationName(expr);
    const obj = methodInvocationObject(expr);
    if (!obj) return null;
    const base = walkBuilder(obj, depth + 1);
    if (base === null) return null;
    if (name === 'path' || name === 'pathSegment') return extendBuilderPath(base, expr, resolveArg);
    if (QUERY_METHODS.has(name) || ['scheme', 'host', 'port', 'build'].includes(name)) return base;
    return null;
  };

  const [first, ...others] = lambdaResults(body, paramName);
  const resolved = first && walkBuilder(first);
  return resolved && others.every((value) => walkBuilder(value) === resolved) ? resolved : null;
}

const HTTP_URL_SEGMENT_METHODS = new Set([
  'addPathSegment',
  'addEncodedPathSegment',
  'addPathSegments',
  'addEncodedPathSegments',
]);

/**
 * Keep a replacement only when OkHttp leaves its encoded spelling intact. A `%` that starts no
 * two-digit escape is declined: whether the client rewrites it is not shown by the source.
 */
function unchangedEncodedPath(value: string | null): string | null {
  if (!value?.startsWith('/') || /[^A-Za-z0-9._~!$&'()*+,;=:@%/-]/u.test(value)) return null;
  if (/%(?![0-9A-Fa-f]{2})/u.test(value)) return null;
  const dotSegment = /^(?:\.|%2e){1,2}$/i;
  return value.split('/').some((segment) => dotSegment.test(segment)) ? null : value;
}

/**
 * Resolve OkHttp `HttpUrl.parse("...")`, `HttpUrl.get("...")`, or
 * `new HttpUrl.Builder()...build()` expressions.
 */
export function extractOkHttpUrlExpression(
  node: Parser.SyntaxNode,
  resolveArg?: JavaArgResolver,
): string | null {
  if (node.type !== 'method_invocation') return null;
  const name = methodInvocationName(node);
  const obj = methodInvocationObject(node);
  if ((name === 'parse' || name === 'get') && obj?.text === 'HttpUrl') {
    return resolveFirstArg(node, resolveArg);
  }
  const walkHttpUrlBuilder = (cur: Parser.SyntaxNode, depth = 0): string | null => {
    if (depth > MAX_BUILDER_DEPTH) return null;
    if (cur.type === 'object_creation_expression') {
      return cur.childForFieldName('type')?.text === 'HttpUrl.Builder' ? '' : null;
    }
    if (cur.type !== 'method_invocation') return null;
    const mName = methodInvocationName(cur);
    const mObj = methodInvocationObject(cur);
    if (!mObj) return null;
    const base = walkHttpUrlBuilder(mObj, depth + 1);
    if (base === null) return null;
    if (mName === 'encodedPath') {
      return unchangedEncodedPath(resolveFirstArg(cur, resolveArg));
    }
    if (mName && HTTP_URL_SEGMENT_METHODS.has(mName)) {
      const sub = resolveFirstArg(cur, resolveArg);
      if (sub === null || !segmentKeepsItsShape(sub, mName.endsWith('Segments'))) return null;
      return appendPath(base, sub);
    }
    if (
      mName === 'scheme' ||
      mName === 'host' ||
      mName === 'port' ||
      mName === 'username' ||
      mName === 'password' ||
      mName === 'addQueryParameter' ||
      mName === 'addEncodedQueryParameter' ||
      mName === 'setQueryParameter' ||
      mName === 'query' ||
      mName === 'fragment' ||
      mName === 'build'
    ) {
      return base;
    }
    return null;
  };
  const built = walkHttpUrlBuilder(node);
  return built && built.length > 0 ? built : null;
}

/**
 * Resolve a statically-derivable path argument to a literal path: a bare
 * string literal, a `URI.create(...)` call, or a `UriComponentsBuilder`
 * fluent chain. Genuinely dynamic arguments → null.
 */
export function extractStaticPathExpression(
  node: Parser.SyntaxNode,
  resolveArg?: JavaArgResolver,
): string | null {
  if (node.type === 'string_literal') return unquoteLiteral(node.text);
  return (
    extractUriCreatePath(node, resolveArg) ?? extractUriComponentsBuilderPath(node, 0, resolveArg)
  );
}

// ─── Builder verb-walks ───────────────────────────────────────────────
// OkHttp / Java-HttpClient encode the request verb on a SIBLING call elsewhere in
// the fluent chain, not on the matched path call. Both queries capture the path
// call (`.url(...)` / `.uri(...)`); these helpers recover the verb by scanning
// the WHOLE chain — transparent to neutral calls (`.addHeader()`/`.header()`/
// `.timeout()`/`.version()`) wherever they sit relative to the path call, so the
// verb resolves whether it precedes or follows the path call.

/** Every `method_invocation` in the fluent chain `pathCall` belongs to, ordered
 *  innermost (next to the construction) → outermost (terminal). Lets the verb-walk
 *  find the verb wherever it sits, and lets the root gates inspect the chain base. */
function builderChainCalls(pathCall: Parser.SyntaxNode): Parser.SyntaxNode[] {
  let innermost = pathCall;
  let obj = methodInvocationObject(innermost);
  while (obj?.type === 'method_invocation') {
    innermost = obj;
    obj = methodInvocationObject(innermost);
  }
  const calls: Parser.SyntaxNode[] = [innermost];
  let cur = innermost;
  let parent = cur.parent;
  while (parent?.type === 'method_invocation' && methodInvocationObject(parent)?.id === cur.id) {
    calls.push(parent);
    cur = parent;
    parent = parent.parent;
  }
  return calls;
}

/** Scan the chain for the verb a `name`-matching helper or a `.method("LITERAL")`
 *  call sets, resolving the LAST such call — each verb-setter overwrites the
 *  previous at runtime, so on the (non-idiomatic) chain that sets two verbs the
 *  one nearest the terminal wins. `null` means "verb is set but not statically
 *  resolvable" (a non-literal/empty `.method(verb)`) → the caller skips rather
 *  than guessing. `defaultVerb` is returned only when the chain has no verb call
 *  at all (a bare build). `verbHelpers` are matched on the method NAME (OkHttp
 *  helpers are lowercase, HttpClient helpers uppercase). */
function inferBuilderVerb(
  pathCall: Parser.SyntaxNode,
  verbHelpers: readonly string[],
  defaultVerb: string,
): string | null {
  let lastVerbCall: Parser.SyntaxNode | null = null;
  for (const call of builderChainCalls(pathCall)) {
    if (call.id === pathCall.id) continue; // the path call itself is never the verb
    const name = methodInvocationName(call);
    if (name === 'method' || (name !== null && verbHelpers.includes(name))) lastVerbCall = call;
  }
  if (lastVerbCall === null) return defaultVerb; // no verb call → builder default
  const name = methodInvocationName(lastVerbCall);
  // Explicit `.method(...)`: a non-empty string-literal verb resolves; a
  // non-literal (variable-bound) OR empty-string verb is unresolvable → null
  // (skip), NOT a guessed default or a malformed empty-method contract.
  if (name === 'method') {
    const verb = firstLiteralArgument(lastVerbCall);
    return verb ? verb.toUpperCase() : null;
  }
  return name === null ? defaultVerb : name.toUpperCase(); // a verb-helper name
}

const OK_HTTP_VERB_HELPERS = ['get', 'head', 'post', 'put', 'delete', 'patch'] as const;
const HTTP_CLIENT_VERB_HELPERS = ['GET', 'POST', 'PUT', 'DELETE', 'HEAD'] as const;

/**
 * Infer an OkHttp request verb by scanning the builder chain around the matched
 * `.url(...)` call: a `.get()/.head()/.post()/.put()/.delete()/.patch()` helper
 * (before or after `.url()`), or a `.method("VERB", …)` literal, wins. Returns
 * `'GET'` only when the chain has NO verb call at all (a bare `.url(...).build()`
 * — OkHttp's real default). Returns `null` for an explicit `.method(verb, …)`
 * whose verb is a non-literal: the verb is set but not statically resolvable, so
 * the caller skips the call rather than asserting a wrong GET (parity with the
 * WebClient long-form variable-bound-verb behavior, which also skips).
 */
export function inferOkHttpMethod(urlCall: Parser.SyntaxNode): string | null {
  return inferBuilderVerb(urlCall, OK_HTTP_VERB_HELPERS, 'GET');
}

/**
 * Infer a Java-`HttpClient` request verb by walking UP the builder chain from the
 * matched `.uri(URI.create("..."))` call: the first `.GET()/.POST()/.PUT()/`
 * `.DELETE()/.HEAD()` verb-helper, or a `.method("VERB", body)` literal, wins.
 * Returns `'GET'` only when the chain has no verb call (a bare `.build()` — the
 * builder's real default). Returns `null` for an explicit `.method(verb, …)` with
 * a non-literal verb (skip, not a guessed GET). The scan is transparent to
 * neutral calls anywhere in the chain (`.header()`/`.timeout()`/`.version()`),
 * before or after `.uri()`, so neither a header/timeout hop nor a verb call's
 * position drops the contract.
 */
export function inferHttpClientMethod(uriCall: Parser.SyntaxNode): string | null {
  return inferBuilderVerb(uriCall, HTTP_CLIENT_VERB_HELPERS, 'GET');
}

// ─── Builder-chain root gates (anti-overreach) ────────────────────────
// The path queries match a bare `.url(...)` / `.uri(URI.create(...))` call on ANY
// receiver so that a builder call BEFORE the path call (`new Request.Builder()`
// `.addHeader(...).url(...)`, `HttpRequest.newBuilder().version(v).uri(...)`) is
// still captured. These gates re-impose the framework anchor in JS — only a chain
// that bottoms out on the right construction emits, so a `.url(...)`/`.uri(...)`
// on an unrelated object does not.

/** True when `urlCall`'s receiver chain bottoms out on a `new Request.Builder()`
 *  object-creation or a tracked `Request.Builder` variable/field. */
export function okHttpUrlRootsAtBuilder(
  urlCall: Parser.SyntaxNode,
  receivers?: HttpClientReceivers,
): boolean {
  let obj = methodInvocationObject(urlCall);
  while (obj?.type === 'method_invocation') obj = methodInvocationObject(obj);
  if (obj?.type === 'object_creation_expression' && isOkHttpRequestBuilderCreation(obj))
    return true;
  return !!obj && !!receivers && lookupReceiver(obj, receivers)?.kind === 'Request.Builder';
}

/** True when `uriCall`'s receiver chain includes a `HttpRequest.newBuilder()`. */
export function httpClientUriRootsAtNewBuilder(uriCall: Parser.SyntaxNode): boolean {
  let obj = methodInvocationObject(uriCall);
  while (obj?.type === 'method_invocation') {
    if (
      methodInvocationName(obj) === 'newBuilder' &&
      methodInvocationObject(obj)?.text === 'HttpRequest'
    )
      return true;
    obj = methodInvocationObject(obj);
  }
  return false;
}

/** True when a `HttpRequest.newBuilder(URI.create(...))` chain ALSO calls `.uri(...)`
 *  later — a later `.uri()` overrides the constructor URI at runtime, so the
 *  constructor-arg path must NOT be emitted (the `.uri()` query emits the override). */
export function httpClientChainHasUriCall(newBuilderCall: Parser.SyntaxNode): boolean {
  return builderChainCalls(newBuilderCall).some(
    (call) => call.id !== newBuilderCall.id && methodInvocationName(call) === 'uri',
  );
}

// ─── Type-aware HTTP client receiver resolution (#1870) ──────────────────

type ReceiverKind = 'RestTemplate' | 'WebClient' | 'Request.Builder' | 'other';

interface ReceiverBinding {
  kind: ReceiverKind;
  visibleFrom: number;
  visibleTo: number;
  baseUrl: string | null;
}

type HttpClientReceivers = Map<number, Map<string, ReceiverBinding>>;

function simpleTypeName(typeNode: Parser.SyntaxNode | null | undefined): string | null {
  if (!typeNode) return null;
  if (typeNode.type === 'type_identifier') return typeNode.text;
  if (typeNode.type === 'scoped_type_identifier') {
    return typeNode.text.split('.').pop() ?? null;
  }
  return null;
}

function unwrapParens(node: Parser.SyntaxNode | null = null): Parser.SyntaxNode | null {
  let cur = node;
  while (cur?.type === 'parenthesized_expression') {
    cur = cur.namedChildren[0] ?? null;
  }
  return cur;
}

function isRestTemplateCreation(node: Parser.SyntaxNode | null | undefined): boolean {
  const expr = unwrapParens(node);
  if (!expr) return false;
  if (expr.type === 'object_creation_expression') {
    return simpleTypeName(expr.childForFieldName('type')) === 'RestTemplate';
  }
  if (expr.type === 'method_invocation') {
    if (methodInvocationName(expr) !== 'build') return false;
    let obj = methodInvocationObject(expr);
    while (obj?.type === 'method_invocation') obj = methodInvocationObject(obj);
    return (
      obj?.type === 'object_creation_expression' &&
      simpleTypeName(obj.childForFieldName('type')) === 'RestTemplateBuilder'
    );
  }
  return false;
}

function isWebClientCreation(node: Parser.SyntaxNode | null | undefined): boolean {
  const expr = unwrapParens(node);
  if (expr?.type !== 'method_invocation') return false;
  const name = methodInvocationName(expr);
  const obj = methodInvocationObject(expr);
  if (name === 'create' && obj?.text === 'WebClient') return true;
  if (name === 'build') {
    let cur = obj;
    while (cur?.type === 'method_invocation') {
      if (
        methodInvocationName(cur) === 'builder' &&
        methodInvocationObject(cur)?.text === 'WebClient'
      ) {
        return true;
      }
      cur = methodInvocationObject(cur);
    }
  }
  return false;
}

function isOkHttpRequestBuilderCreation(node: Parser.SyntaxNode | null | undefined): boolean {
  const expr = unwrapParens(node);
  let cur = expr;
  while (cur?.type === 'method_invocation') cur = methodInvocationObject(cur);
  return (
    cur?.type === 'object_creation_expression' &&
    cur.childForFieldName('type')?.text === 'Request.Builder'
  );
}

/**
 * Extract a baseUrl argument from `WebClient.create(baseUrl)` or
 * `WebClient.builder()...baseUrl(baseUrl)...build()`.
 */
export function extractWebClientBaseUrlFromExpr(
  node: Parser.SyntaxNode | null | undefined,
  resolveArg?: JavaArgResolver,
): string | null {
  const expr = unwrapParens(node);
  if (expr?.type !== 'method_invocation') return null;
  const name = methodInvocationName(expr);
  const obj = methodInvocationObject(expr);
  if (name === 'create' && obj?.text === 'WebClient') return resolveFirstArg(expr, resolveArg);
  if (name !== 'build') return null;
  let lastBaseCall: Parser.SyntaxNode | null = null;
  for (let call = obj; call?.type === 'method_invocation'; call = methodInvocationObject(call)) {
    const method = methodInvocationName(call);
    if (method === 'baseUrl') lastBaseCall ??= call;
    if (method === 'builder' && methodInvocationObject(call)?.text === 'WebClient') {
      return lastBaseCall ? resolveFirstArg(lastBaseCall, resolveArg) : null;
    }
  }
  return null;
}

function receiverKind(
  type: Parser.SyntaxNode | null,
  value: Parser.SyntaxNode | null,
): ReceiverKind {
  const name = simpleTypeName(type);
  if (name === 'RestTemplate' || name === 'WebClient') return name;
  if (type?.text === 'Request.Builder' || type?.text.endsWith('.Request.Builder'))
    return 'Request.Builder';
  if (name === 'var') {
    if (isRestTemplateCreation(value)) return 'RestTemplate';
    if (isWebClientCreation(value)) return 'WebClient';
    if (isOkHttpRequestBuilderCreation(value)) return 'Request.Builder';
  }
  return 'other';
}

const TYPE_BODIES = new Set(['class_body', 'interface_body', 'enum_body', 'annotation_type_body']);
const RECEIVER_SCOPES = new Set([
  ...TYPE_BODIES,
  'block',
  'constructor_body',
  'method_declaration',
  'constructor_declaration',
  'lambda_expression',
  'for_statement',
  'switch_block',
  'switch_rule',
  'catch_clause',
  'try_with_resources_statement',
]);

function thisField(node: Parser.SyntaxNode | null): Parser.SyntaxNode | null {
  if (node?.type !== 'field_access' || node.childForFieldName('object')?.type !== 'this')
    return null;
  return node.childForFieldName('field');
}

function receiverName(node: Parser.SyntaxNode): string | undefined {
  return node.type === 'identifier' ? node.text : thisField(node)?.text;
}

function lookupReceiver(
  node: Parser.SyntaxNode,
  receivers: HttpClientReceivers,
): ReceiverBinding | undefined {
  const name = receiverName(node);
  if (!name) return undefined;
  const fieldOnly = node.type === 'field_access';
  for (let scope = node.parent; scope; scope = scope.parent) {
    if (fieldOnly && !TYPE_BODIES.has(scope.type)) continue;
    const binding = receivers.get(scope.id)?.get(name);
    if (binding && binding.visibleFrom <= node.startIndex && node.startIndex < binding.visibleTo)
      return binding;
    if (fieldOnly) break;
  }
  return undefined;
}

function declareReceiver(
  receivers: HttpClientReceivers,
  scope: Parser.SyntaxNode,
  name: Parser.SyntaxNode | null,
  type: Parser.SyntaxNode | null,
  value: Parser.SyntaxNode | null,
  resolveArg?: JavaArgResolver,
  visibleTo = scope.endIndex,
): void {
  if (!name) return;
  const bindings = receivers.get(scope.id) ?? new Map<string, ReceiverBinding>();
  const kind = receiverKind(type, value);
  bindings.set(name.text, {
    kind,
    visibleFrom: TYPE_BODIES.has(scope.type) ? scope.startIndex : name.startIndex,
    visibleTo,
    baseUrl: kind === 'WebClient' ? extractWebClientBaseUrlFromExpr(value, resolveArg) : null,
  });
  receivers.set(scope.id, bindings);
}

function collectReceiverDeclaration(
  node: Parser.SyntaxNode,
  scope: Parser.SyntaxNode,
  receivers: HttpClientReceivers,
  resolveArg?: JavaArgResolver,
): void {
  const name = node.childForFieldName('name');
  const type = node.childForFieldName('type');
  switch (node.type) {
    case 'variable_declarator': {
      // A trailing array dimension belongs to the declarator, not its shared type.
      const declaredType =
        node.childForFieldName('dimensions') ?? node.parent?.childForFieldName('type');
      declareReceiver(
        receivers,
        scope,
        name,
        declaredType,
        node.childForFieldName('value'),
        resolveArg,
      );
      break;
    }
    case 'formal_parameter':
    case 'catch_formal_parameter': {
      const owner = node.parent?.parent;
      const body = owner?.type === 'record_declaration' ? owner.childForFieldName('body') : null;
      declareReceiver(
        receivers,
        body ?? scope,
        name,
        node.childForFieldName('dimensions') ?? type,
        null,
      );
      break;
    }
    case 'enhanced_for_statement': {
      const body = node.childForFieldName('body');
      if (body) declareReceiver(receivers, body, name, type, null);
      break;
    }
    case 'resource': {
      const body = scope.childForFieldName('body');
      if (body)
        declareReceiver(
          receivers,
          scope,
          name,
          type,
          node.childForFieldName('value'),
          resolveArg,
          body.endIndex,
        );
      break;
    }
    case 'lambda_expression': {
      const params = node.childForFieldName('parameters');
      if (params?.type === 'identifier') declareReceiver(receivers, scope, params, null, null);
      if (params?.type === 'inferred_parameters') {
        for (const param of params.namedChildren)
          declareReceiver(receivers, scope, param, null, null);
      }
      break;
    }
  }
}

/** Index declarations first so a field is visible even from methods above it. */
export function collectHttpClientReceivers(
  tree: Parser.Tree,
  resolveArg?: JavaArgResolver,
): HttpClientReceivers {
  const receivers: HttpClientReceivers = new Map();
  const assignments: Parser.SyntaxNode[] = [];
  function visit(node: Parser.SyntaxNode, enclosing: Parser.SyntaxNode): void {
    const scope = RECEIVER_SCOPES.has(node.type) ? node : enclosing;
    collectReceiverDeclaration(node, scope, receivers, resolveArg);
    if (node.type === 'assignment_expression') assignments.push(node);
    for (const child of node.namedChildren) visit(child, scope);
  }
  visit(tree.rootNode, tree.rootNode);
  for (const assignment of assignments) {
    const left = assignment.childForFieldName('left');
    const binding = left && lookupReceiver(left, receivers);
    if (binding?.kind !== 'WebClient' || binding.baseUrl === null) continue;
    const assigned = extractWebClientBaseUrlFromExpr(
      assignment.childForFieldName('right'),
      resolveArg,
    );
    if (assigned !== binding.baseUrl) binding.baseUrl = null;
  }
  return receivers;
}

function matchesReceiver(
  expr: Parser.SyntaxNode | null,
  receivers: HttpClientReceivers,
  kind: ReceiverKind,
  conventionalName: string,
): boolean {
  if (!expr) return false;
  const binding = lookupReceiver(expr, receivers);
  // Retain the conventional receiver for fragments and inherited fields without a declaration here.
  return binding ? binding.kind === kind : receiverName(expr) === conventionalName;
}

export function isRestTemplateReceiver(
  objNode: Parser.SyntaxNode | undefined,
  receivers: HttpClientReceivers,
): boolean {
  const expr = unwrapParens(objNode);
  return (
    matchesReceiver(expr, receivers, 'RestTemplate', 'restTemplate') || isRestTemplateCreation(expr)
  );
}

export function isWebClientReceiver(
  objNode: Parser.SyntaxNode | undefined,
  receivers: HttpClientReceivers,
): boolean {
  const expr = unwrapParens(objNode);
  return matchesReceiver(expr, receivers, 'WebClient', 'webClient') || isWebClientCreation(expr);
}

export function resolveWebClientReceiverBaseUrl(
  objNode: Parser.SyntaxNode | undefined,
  receivers: HttpClientReceivers,
  resolveArg?: JavaArgResolver,
): string | null {
  const expr = unwrapParens(objNode);
  if (!expr) return null;
  return (
    lookupReceiver(expr, receivers)?.baseUrl ?? extractWebClientBaseUrlFromExpr(expr, resolveArg)
  );
}

export function joinWebClientBaseAndPath(baseUrl: string | null, subPath: string): string {
  if (!baseUrl) return subPath;
  if (/^https?:\/\//i.test(subPath)) return subPath;
  if (!subPath) return baseUrl;
  // Spring appends a relative URI to the existing path. Only an authority
  // without a path supplies an implicit leading slash (host + "x" -> host/x).
  const basePath = baseUrl.split(/[?#]/, 1)[0];
  if (
    !subPath.startsWith('/') &&
    !basePath.endsWith('/') &&
    !/^(?:https?:)?\/\/[^/]+$/i.test(basePath)
  ) {
    return basePath + subPath;
  }
  return joinPathSegments(basePath, subPath);
}

const URI_SCOPE_BOUNDARIES = new Set([
  'class_declaration',
  'method_declaration',
  'constructor_declaration',
  'lambda_expression',
  'static_initializer',
  'record_declaration',
  'enum_declaration',
  'interface_declaration',
]);

/** An initializer block is a scope of its own: its locals are not fields of the class around it. */
function isUriScopeBoundary(node: Parser.SyntaxNode): boolean {
  return (
    URI_SCOPE_BOUNDARIES.has(node.type) ||
    (node.type === 'block' && node.parent?.type === 'class_body')
  );
}

/** Where a simple name is declared, innermost first (JLS 6.4.1: the innermost declaration wins). */
export type NameBinding =
  /** A local or parameter of `scope`, a method or constructor, whose value its variable map holds. */
  | { kind: 'method-local'; scope: Parser.SyntaxNode }
  /**
   * A lambda, catch, loop, resource or pattern variable, or a local inside a lambda. A pattern
   * variable is `flowScoped`: its scope follows the flow of its condition, which the lookup
   * only bounds by the enclosing method, so it does not prove the name is hidden at a given use.
   */
  | { kind: 'other-local'; flowScoped?: true }
  | { kind: 'field'; owner: Parser.SyntaxNode };

const METHOD_SCOPES = new Set(['method_declaration', 'constructor_declaration']);

function declaresName(declaration: Parser.SyntaxNode, name: string): boolean {
  return declaration.namedChildren.some(
    (child) =>
      child.type === 'variable_declarator' && child.childForFieldName('name')?.text === name,
  );
}

function parameterNames(parameters: Parser.SyntaxNode | null): string[] {
  if (!parameters) return [];
  if (parameters.type === 'identifier') return [parameters.text];
  return parameters.namedChildren.flatMap((parameter) =>
    parameter.type === 'identifier'
      ? [parameter.text]
      : [parameter.childForFieldName('name')?.text ?? parameter.namedChildren.at(-1)?.text ?? ''],
  );
}

function hasPatternBinding(scope: Parser.SyntaxNode, name: string): boolean {
  return (
    scope
      .descendantsOfType('instanceof_expression')
      .some((e) => e.childForFieldName('name')?.text === name) ||
    scope.descendantsOfType('type_pattern').some((p) => p.namedChildren.at(-1)?.text === name) ||
    scope
      .descendantsOfType('record_pattern_component')
      .some((c) => c.namedChildren.at(-1)?.text === name)
  );
}

function methodScopeOf(node: Parser.SyntaxNode): Parser.SyntaxNode | null {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (cur.type === 'lambda_expression') return null; // a lambda body has no map of its own
    if (METHOD_SCOPES.has(cur.type) || cur.type === 'class_declaration') return cur;
  }
  return null;
}

function declaresField(body: Parser.SyntaxNode, name: string): boolean {
  const members = body.namedChildren.flatMap((child) =>
    child.type === 'enum_body_declarations' ? child.namedChildren : [child],
  );
  return members.some(
    (member) => member.type === 'field_declaration' && declaresName(member, name),
  );
}

type ScopeReader = (
  parent: Parser.SyntaxNode,
  node: Parser.SyntaxNode,
  name: string,
) => NameBinding | null;

const OTHER_LOCAL: NameBinding = { kind: 'other-local' };
const PATTERN_LOCAL: NameBinding = { kind: 'other-local', flowScoped: true };

const parametersDeclare = (parent: Parser.SyntaxNode, name: string): boolean =>
  parameterNames(parent.childForFieldName('parameters')).includes(name);

/** The locals a block declares before `node`; a local inside a lambda has no map. */
const blockLocal: ScopeReader = (parent, node, name) => {
  const statements = parent.namedChildren.flatMap((child) =>
    child.type === 'switch_block_statement_group' ? child.namedChildren : [child],
  );
  const declaration = statements.find(
    (statement) =>
      statement.type === 'local_variable_declaration' &&
      statement.startIndex <= node.startIndex &&
      declaresName(statement, name),
  );
  if (!declaration) return null;
  const scope = methodScopeOf(declaration);
  return scope ? { kind: 'method-local', scope } : OTHER_LOCAL;
};

const SCOPE_READERS: Record<string, ScopeReader> = {
  lambda_expression: (parent, _node, name) => {
    if (parametersDeclare(parent, name)) return OTHER_LOCAL;
    return hasPatternBinding(parent, name) ? PATTERN_LOCAL : null;
  },
  method_declaration: (parent, _node, name) => {
    if (parametersDeclare(parent, name)) return { kind: 'method-local', scope: parent };
    return hasPatternBinding(parent, name) ? PATTERN_LOCAL : null;
  },
  block: blockLocal,
  constructor_body: blockLocal,
  switch_block: blockLocal,
  for_statement: (parent, _node, name) =>
    parent
      .childrenForFieldName('init')
      .some((init) => init.type === 'local_variable_declaration' && declaresName(init, name))
      ? OTHER_LOCAL
      : null,
  // The loop variable is in scope in the body only, not in the iterable expression.
  enhanced_for_statement: (parent, node, name) =>
    parent.childForFieldName('name')?.text === name &&
    node.startIndex >= (parent.childForFieldName('body')?.startIndex ?? Infinity)
      ? OTHER_LOCAL
      : null,
  catch_clause: (parent, _node, name) =>
    parent.namedChildren.some(
      (child) =>
        child.type === 'catch_formal_parameter' && child.childForFieldName('name')?.text === name,
    )
      ? OTHER_LOCAL
      : null,
  try_with_resources_statement: (parent, _node, name) =>
    (parent.childForFieldName('resources')?.namedChildren ?? []).some(
      (resource) => resource.childForFieldName('name')?.text === name,
    )
      ? OTHER_LOCAL
      : null,
};
SCOPE_READERS.constructor_declaration = SCOPE_READERS.method_declaration;

/** The declaration `parent` contributes for `name` read at `node`, if any. */
function localDeclaredBy(
  parent: Parser.SyntaxNode,
  node: Parser.SyntaxNode,
  name: string,
): NameBinding | null {
  return SCOPE_READERS[parent.type]?.(parent, node, name) ?? null;
}

/**
 * Which declaration the simple name `node` reads: a local or parameter, a field of an enclosing
 * class, or none the file can see (inherited, imported, unknown). A declaration hides every
 * outer one, so a local never reads a constant of the same name.
 */
export function bindingOfSimpleName(node: Parser.SyntaxNode): NameBinding | null {
  const name = node.text;
  for (let parent = node.parent; parent; parent = parent.parent) {
    const local = localDeclaredBy(parent, node, name);
    if (local) return local;
    if (TYPE_BODIES.has(parent.type) && declaresField(parent, name))
      return { kind: 'field', owner: parent };
  }
  return null;
}

/** Whether `condition` binds `name` when it is true: an `instanceof` pattern, alone or in a `&&`. */
function bindsWhenTrue(condition: Parser.SyntaxNode | null, name: string): boolean {
  const expr = unwrapParens(condition);
  if (expr?.type === 'instanceof_expression')
    return expr.childForFieldName('name')?.text === name || hasPatternBinding(expr, name);
  if (expr?.type !== 'binary_expression' || expr.childForFieldName('operator')?.text !== '&&')
    return false;
  return (
    bindsWhenTrue(expr.childForFieldName('left'), name) ||
    bindsWhenTrue(expr.childForFieldName('right'), name)
  );
}

/** The one scope of a pattern variable the lookup can settle: the `then` branch of its `if`. */
function isInPatternScope(node: Parser.SyntaxNode, name: string): boolean {
  for (let child = node, parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (
      parent.type === 'if_statement' &&
      parent.childForFieldName('consequence')?.id === child.id &&
      bindsWhenTrue(parent.childForFieldName('condition'), name)
    )
      return true;
  }
  return false;
}

/**
 * The body of the class that `this` names at `node`: the innermost enclosing class, interface or
 * enum body, since only a class body introduces an instance (JLS 15.8.3), so a lambda body and the
 * arguments of an anonymous class creation keep the enclosing one. With a `qualifier` (`Row.this`,
 * JLS 15.8.4) it is the body of the enclosing class of that name.
 */
function thisInstanceBody(node: Parser.SyntaxNode, qualifier?: string): Parser.SyntaxNode | null {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (!TYPE_BODIES.has(parent.type)) continue;
    if (!qualifier || parent.parent?.childForFieldName('name')?.text === qualifier) return parent;
  }
  return null;
}

/** The field `this.f` or `Row.this.f` names, with the body of the class whose instance it is. */
function thisFieldTarget(
  target: Parser.SyntaxNode,
): { name: string; body: Parser.SyntaxNode | null } | null {
  const object = target.childForFieldName('object');
  const field = target.childForFieldName('field');
  if (target.type !== 'field_access' || !object || !field) return null;
  if (object.type === 'this') return { name: field.text, body: thisInstanceBody(target) };
  if (object.type !== 'field_access' || object.childForFieldName('field')?.type !== 'this')
    return null;
  const qualifier = object.childForFieldName('object')?.text.split('.').at(-1);
  return { name: field.text, body: thisInstanceBody(target, qualifier) };
}

/**
 * The field of the class with body `classBody` that the assignment target `left` writes, or
 * undefined. `this.f = x` writes a field of the class whose instance `this` is (an anonymous,
 * local or member class, record or enum, or an enum constant body, has its own; `Row.this.f`
 * names Row's), so a write inside such a body is not attributed to the class around it. A simple
 * name writes a field only when no local, parameter or loop variable hides it (JLS 6.4.1), so
 * `f = x` on a local named like a field does not. A name whose binding the file cannot settle (a
 * pattern variable outside the `then` branch of its `if`, an inherited field) is taken as the
 * field, because a write that is not seen would leave a stale path.
 */
function assignedClassField(
  left: Parser.SyntaxNode,
  classBody: Parser.SyntaxNode,
): string | undefined {
  if (left.type !== 'identifier') {
    const written = thisFieldTarget(left);
    return written?.body?.id === classBody.id ? written.name : undefined;
  }
  const binding = bindingOfSimpleName(left);
  if (binding?.kind === 'field') return binding.owner.id === classBody.id ? left.text : undefined;
  if (binding?.kind === 'other-local' && binding.flowScoped)
    return isInPatternScope(left, left.text) ? undefined : left.text;
  return binding ? undefined : left.text;
}

/**
 * Every field the class `declaration` writes, in its constructors, methods and initializers, and
 * in the classes nested in it that reach its fields by `Row.this.f` or by a simple name.
 */
function classFieldWrites(declaration: Parser.SyntaxNode): Set<string> {
  const names = new Set<string>();
  const body = declaration.childForFieldName('body');
  const scan = (node: Parser.SyntaxNode): void => {
    const left = node.type === 'assignment_expression' ? node.childForFieldName('left') : null;
    const name = left && body ? assignedClassField(left, body) : undefined;
    if (name) names.add(name);
    for (const child of node.namedChildren) scan(child);
  };
  scan(declaration);
  return names;
}

/**
 * The named class whose field `this.<name>` reads, with that name, or null when `this` is not
 * the instance of a class that declares it (an anonymous class, an enum, an inherited field).
 */
export function thisFieldOwner(
  access: Parser.SyntaxNode,
): { owner: Parser.SyntaxNode; name: string } | null {
  const name = thisField(access)?.text;
  if (!name) return null;
  for (let parent = access.parent; parent; parent = parent.parent) {
    if (parent.type !== 'class_body') continue;
    const owner = parent.parent;
    return owner?.type === 'class_declaration' && declaresField(parent, name)
      ? { owner, name }
      : null;
  }
  return null;
}

function eligibleUriInitializer(
  type: string | null,
  value: Parser.SyntaxNode | null,
  isFinal: boolean,
): boolean {
  if (!value) return false;
  if (type === 'URI' || type === 'HttpUrl') return true;
  if (type !== 'String' && type !== 'var') return false;
  // A `final` String initialised with a literal is a constant variable (JLS 4.12.4).
  // An ordinary string local can be a runtime URL; require evidence of construction.
  return isFinal || value.type !== 'string_literal';
}

function isFinalDeclaration(declaration: Parser.SyntaxNode): boolean {
  const modifiers = declaration.namedChildren.find((child) => child.type === 'modifiers');
  return modifiers?.children.some((child) => child.type === 'final') ?? false;
}

function identifiersByName(scope: Parser.SyntaxNode): Map<string, Parser.SyntaxNode[]> {
  const byName = new Map<string, Parser.SyntaxNode[]>();
  for (const id of scope.descendantsOfType('identifier')) {
    const sameName = byName.get(id.text) ?? [];
    sameName.push(id);
    byName.set(id.text, sameName);
  }
  return byName;
}

/**
 * Whether every use of a local's name (`occurrences`) lies in the part of its block after the
 * declarator. A local declared inside a branch or a loop body is then read only where it is in
 * scope, so a map keyed by name cannot hand its value to a field or another variable of that
 * name. The declarator's own initializer counts as outside: `this.url` there names a field.
 */
function isConfinedToBlock(
  declaration: Parser.SyntaxNode,
  declarator: Parser.SyntaxNode,
  occurrences: readonly Parser.SyntaxNode[],
): boolean {
  const parent = declaration.parent;
  const block = parent?.type === 'switch_block_statement_group' ? parent.parent : parent;
  const nameNode = declarator.childForFieldName('name');
  if (!block || !nameNode) return false;
  return occurrences.every(
    (id) =>
      id.id === nameNode.id ||
      (id.startIndex >= declarator.endIndex && id.endIndex <= block.endIndex),
  );
}

/**
 * Collect statically-resolvable `String`, `URI`, `HttpUrl`, and `var` local/field
 * variable values inside a method/constructor/class scope. Reassignments, shadowed
 * parameters/locals, and a name declared inside a branch, loop or other nested block that is
 * also used outside that block are poisoned so dynamic or overridden values never emit stale
 * routes. A request built under a condition still has the URL its declaration gives.
 */
export function collectScopeUriVars(
  scopeNode: Parser.SyntaxNode,
  resolveInitializer: (
    node: Parser.SyntaxNode,
    finals: ReadonlyMap<string, string>,
  ) => string | null,
  fallbackVars?: ReadonlyMap<string, string>,
): Map<string, string> {
  const vars = new Map<string, string>();
  const poisoned = new Set<string>();
  // Constant variables (JLS 4.12.4) read by a later initializer while the scope is collected.
  const finals = new Map<string, string>();

  const isControlFlowBranch = (n: Parser.SyntaxNode): boolean =>
    n.type === 'if_statement' ||
    n.type === 'for_statement' ||
    n.type === 'enhanced_for_statement' ||
    n.type === 'while_statement' ||
    n.type === 'do_statement' ||
    n.type === 'switch_expression' ||
    n.type === 'switch_statement_expression' ||
    n.type === 'try_statement' ||
    n.type === 'catch_clause';

  // Any other block of the scope, a bare, labeled or `synchronized` block or an anonymous class
  // body, ends the scope of what it declares (JLS 6.4) just as a branch does.
  const isNestedBody = (n: Parser.SyntaxNode): boolean =>
    (n.type === 'block' || n.type === 'constructor_body' || n.type === 'class_body') &&
    n.parent?.id !== scopeNode.id;

  function poison(name: string | undefined): void {
    if (!name) return;
    poisoned.add(name);
    vars.delete(name);
    finals.delete(name);
  }

  let identifiers: Map<string, Parser.SyntaxNode[]> | undefined;
  // A declaration outside every branch or nested block is read by name over the whole scope; one
  // inside only where the name is used nowhere else.
  const usable = (
    declaration: Parser.SyntaxNode,
    declarator: Parser.SyntaxNode,
    name: string,
    inBranch: boolean,
  ): boolean => {
    if (!inBranch) return true;
    identifiers ??= identifiersByName(scopeNode);
    return isConfinedToBlock(declaration, declarator, identifiers.get(name) ?? []);
  };

  function recordDeclaration(declaration: Parser.SyntaxNode, inBranch: boolean): void {
    const type = simpleTypeName(declaration.childForFieldName('type'));
    const isFinal = isFinalDeclaration(declaration);
    for (const child of declaration.namedChildren) {
      if (child.type !== 'variable_declarator') continue;
      const name = child.childForFieldName('name')?.text;
      if (!name) continue;
      const value = child.childForFieldName('value');
      const eligible =
        !poisoned.has(name) &&
        !vars.has(name) &&
        eligibleUriInitializer(type, value, isFinal) &&
        usable(declaration, child, name, inBranch);
      const resolved = eligible ? resolveInitializer(value, finals) : null;
      if (resolved === null) poison(name);
      else vars.set(name, resolved);
      if (resolved !== null && isFinal && (type === 'String' || type === 'var'))
        finals.set(name, resolved);
    }
  }

  const visit = (node: Parser.SyntaxNode, inBranch: boolean): void => {
    if (node.id !== scopeNode.id && isUriScopeBoundary(node)) return;
    const nextInBranch = inBranch || isControlFlowBranch(node) || isNestedBody(node);
    if (node.type === 'formal_parameter') poison(node.childForFieldName('name')?.text);
    if (node.type === 'field_declaration' || node.type === 'local_variable_declaration') {
      recordDeclaration(node, nextInBranch);
    }
    if (node.type === 'assignment_expression') {
      // `this.x = ...` writes a field, not a local of this scope that is named `x`.
      const left = node.childForFieldName('left');
      if (left?.type === 'identifier') poison(left.text);
    }
    for (const child of node.namedChildren) visit(child, nextInBranch);
  };

  visit(scopeNode, false);

  // For class scopes, also poison every field the class writes, by `this.<field> = ...` or by
  // a simple name no variable hides, inside its constructors, methods and initializers, so
  // runtime-mutated fields are not folded.
  if (scopeNode.type === 'class_declaration') {
    for (const name of classFieldWrites(scopeNode)) poison(name);
  }

  if (fallbackVars) {
    for (const [k, v] of fallbackVars) {
      if (!vars.has(k) && !poisoned.has(k)) vars.set(k, v);
    }
  }
  return vars;
}
