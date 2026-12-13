import {
  SpringAnnotationProject,
  type AnnotationLookup,
} from '../../../ingestion/route-extractors/spring-annotation-project.js';
import { inSeries } from '../../../../lib/utils.js';
import Parser from 'tree-sitter';
import { springRouteSyntax, springProjectSources } from './jvm.js';
import type { Operand } from '../../../ingestion/route-extractors/constant-resolver.js';
import { createTreeReleaser } from '../../../tree-sitter/native-tree-release.js';
import {
  compilePatterns,
  runCompiledPatterns,
  unquoteLiteral,
  type CaptureMap,
  type LanguagePatterns,
} from '../tree-sitter-scanner.js';
import {
  intersectSpringHttpMethods,
  findEnclosingClass,
  joinPath,
  type SharedSpringType,
} from '../../../ingestion/route-extractors/spring-shared.js';
import {
  REST_TEMPLATE_TO_HTTP,
  WEB_CLIENT_SHORT_TO_HTTP,
  WEB_CLIENT_LONG_VERB_RE,
  EXCHANGE_ANNOTATION_TO_HTTP,
  parseRequestLine,
  springProviderPath,
  scanSpringInheritanceProject,
  OPENFEIGN_FRAMEWORK,
  HTTP_INTERFACE_FRAMEWORK,
  FEIGN_CONFIDENCE,
  REQUEST_LINE_CONFIDENCE,
  EXCHANGE_CONFIDENCE,
} from './spring-consumer-shared.js';
import {
  expandJavaWildcardStaticImports,
  extractJavaModuleConstants,
  foldJavaOperands,
  isJavaConstantFile,
  parseJavaConstOperands,
  prepareJavaRouteConstants,
  type JavaConstantIndex,
  type RepoConstants,
} from '../../../ingestion/route-extractors/java-const-resolver.js';
import {
  extractStaticPathExpression,
  extractWebClientUriBuilderLambdaPath,
  extractOkHttpUrlExpression,
  inferOkHttpMethod,
  inferHttpClientMethod,
  okHttpUrlRootsAtBuilder,
  httpClientUriRootsAtNewBuilder,
  httpClientChainHasUriCall,
  collectHttpClientReceivers,
  isRestTemplateReceiver,
  isWebClientReceiver,
  resolveWebClientReceiverBaseUrl,
  joinWebClientBaseAndPath,
  bindingOfSimpleName,
  collectScopeUriVars,
  thisFieldOwner,
} from './java-static-path.js';
import type { HttpDetection, HttpLanguagePlugin, HttpProjectScan } from './types.js';

const {
  language: Java,
  annotationName,
  controllerAnnotations,
  declarationAnnotations,
  declaredName,
  directMethods: collectDirectMethods,
  hasSpringAnnotation,
  implementedInterfaceNames: collectImplementedInterfaces,
  isRouteMemberKey,
  memberKeyName,
  mappingHttpMethods,
  nonClassOwnerServes,
  annotationHasRouteMember,
  springAnnotationBinder,
  springMethodOwner,
  springTypeMappings,
  typeRequestMethods,
} = springRouteSyntax;

/**
 * Java HTTP plugin. Handles:
 *   - Spring `@RequestMapping` class prefixes + shortcut/`@RequestMapping` method annotations
 *   - Spring `RestTemplate.getForObject/...`, `exchange(...)`
 *   - Spring `WebClient.method(HttpMethod.X, ...)`, `WebClient.get().uri(...)`
 *   - OkHttp `new Request.Builder().url("...")`
 *   - OpenFeign interfaces with Spring MVC method annotations or
 *     native `@RequestLine("METHOD /path")` annotations
 *   - Java / Apache HttpClient literal request construction
 *
 * Every route-defining annotation (class/interface `@RequestMapping`
 * prefixes, `@FeignClient(path)` prefixes, `@(Get|...)Mapping` method
 * routes and native `@RequestLine`s) is matched by a single consolidated
 * query (`JAVA_ROUTE_ANNOTATION_PATTERNS`) in one pass via
 * `scanRouteAnnotations`. The `scan` function then walks up from each
 * matched method to its enclosing class/interface to combine the prefix
 * with the method path. Call-site consumers (RestTemplate, WebClient,
 * OkHttp, Java/Apache HttpClient) keep their own focused queries.
 */

// Each route-defining annotation has two AST shapes — a positional argument
// and a named one — that must both be matched:
//   @RequestMapping("/api")          → (annotation_argument_list (string_literal))
//   @RequestMapping(path = "/api")   → (annotation_argument_list (element_value_pair key:(identifier) value:(string_literal)))
//   @RequestMapping(value = "/api")  → same as above
// For named arguments only the route member keys (`path`/`value`) carry a URL;
// non-route attributes (`produces`, `consumes`, `headers`, `name`, `params`)
// would otherwise be mis-extracted (e.g. `produces = "application/json"` would
// corrupt every route). That key filtering is done in `isRouteMemberKey`, and
// all of these annotations are matched by the one `JAVA_ROUTE_ANNOTATION_PATTERNS`
// query below (see its header for why the filtering lives in JS, not the query).
// The Spring class/interface view (`SharedSpringType`) and the interface-based
// controller inheritance algorithm (`scanSpringInheritanceProject`) are shared
// with kotlin.ts via spring-consumer-shared.ts so both plugins emit identical
// provider contracts. `collectSpringTypes` below produces that shared shape.

// ─── Route-defining annotations (one generic query, one pass) ─────────
// Every Java route-mapper annotation shares one shape: an annotation carrying a
// string argument — positional `"..."` or named `key = "..."`, each also in its
// array form `{"..."}` / `key = {"..."}` (Spring's `path`/`value` are
// `String[]`) — on a class, interface, or method. This SINGLE query matches that
// shape generically; the `@value` capture is an alternation over a bare
// `string_literal` and one nested in an `element_value_array_initializer`, so a
// single-element array yields the same `@value` (a multi-element array yields one
// match per element). `scanRouteAnnotations` then reads the annotation NAME
// (`@ann`) and declaration kind (`@node.type`) in its for-loop to decide what
// each match means. Adding a new framework annotation that follows this shape is
// a change to that loop (and the lookup maps), not to this query.
//
// Captures (shared across all branches; intentionally framework-agnostic):
//   @ann    → the annotation name identifier (RequestMapping, GetMapping, RequestLine, …)
//   @node   → the enclosing declaration (class_declaration | interface_declaration | method_declaration)
//   @value  → the string-literal argument
//   @key    → the named-argument member key (absent for the positional shape)
//   @member → the method name (method_declaration branches only)
//
// The query carries NO `#eq?` / `#match?` predicates. Under the pinned
// tree-sitter 0.21.x binding a top-level `[ ... ]` alternation compiles to one
// pattern whose text predicates share a single bucket keyed by capture name, and
// a `#match?` against a capture absent from the matched branch evaluates FALSE —
// silently dropping sibling-branch matches. Keeping the query predicate-free
// sidesteps that hazard entirely; all name/key discrimination lives in the
// for-loop, where it reads as straight-line code.
//
// FULLY-QUALIFIED route annotations ARE matched. `@ann` binds either an
// `identifier` (simple name) or a `scoped_identifier` (a FQN annotation such as
// `@org.springframework…GetMapping("/x")`); the for-loop discriminates on the trailing
// segment and reads the annotation only where `springAnnotationBinder` says the name
// is not another type's (a qualified name is the framework's only when its qualifier is
// the framework's package). This is a node-type widening only — the query stays
// predicate-free, so it does NOT reintroduce the bucket hazard above.
const JAVA_ROUTE_ANNOTATION_PATTERNS = compilePatterns({
  name: 'java-route-annotation',
  language: Java,
  patterns: [
    {
      meta: {},
      query: `
        [
          (class_declaration
            (modifiers
              (annotation
                name: [(identifier) (scoped_identifier)] @ann
                arguments: (annotation_argument_list [(string_literal) @value (element_value_array_initializer (string_literal) @value)])))) @node
          (interface_declaration
            (modifiers
              (annotation
                name: [(identifier) (scoped_identifier)] @ann
                arguments: (annotation_argument_list [(string_literal) @value (element_value_array_initializer (string_literal) @value)])))) @node
          (class_declaration
            (modifiers
              (annotation
                name: [(identifier) (scoped_identifier)] @ann
                arguments: (annotation_argument_list
                  (element_value_pair
                    key: (identifier) @key
                    value: [(string_literal) @value (element_value_array_initializer (string_literal) @value)]))))) @node
          (interface_declaration
            (modifiers
              (annotation
                name: [(identifier) (scoped_identifier)] @ann
                arguments: (annotation_argument_list
                  (element_value_pair
                    key: (identifier) @key
                    value: [(string_literal) @value (element_value_array_initializer (string_literal) @value)]))))) @node
          (method_declaration
            (modifiers
              (annotation
                name: [(identifier) (scoped_identifier)] @ann
                arguments: (annotation_argument_list [(string_literal) @value (element_value_array_initializer (string_literal) @value)])))
            name: (identifier) @member) @node
          (method_declaration
            (modifiers
              (annotation
                name: [(identifier) (scoped_identifier)] @ann
                arguments: (annotation_argument_list
                  (element_value_pair
                    key: (identifier) @key
                    value: [(string_literal) @value (element_value_array_initializer (string_literal) @value)]))))
            name: (identifier) @member) @node
          (class_declaration
            (modifiers
              (annotation
                name: [(identifier) (scoped_identifier)] @ann
                arguments: (annotation_argument_list [(identifier) @value_expr (field_access) @value_expr (binary_expression) @value_expr (element_value_array_initializer [(identifier) (field_access) (binary_expression)] @value_expr)])))) @node
          (class_declaration
            (modifiers
              (annotation
                name: [(identifier) (scoped_identifier)] @ann
                arguments: (annotation_argument_list
                  (element_value_pair
                    key: (identifier) @key
                    value: [(identifier) @value_expr (field_access) @value_expr (binary_expression) @value_expr (element_value_array_initializer [(identifier) (field_access) (binary_expression)] @value_expr)]))))) @node
          (interface_declaration
            (modifiers
              (annotation
                name: [(identifier) (scoped_identifier)] @ann
                arguments: (annotation_argument_list [(identifier) @value_expr (field_access) @value_expr (binary_expression) @value_expr (element_value_array_initializer [(identifier) (field_access) (binary_expression)] @value_expr)])))) @node
          (interface_declaration
            (modifiers
              (annotation
                name: [(identifier) (scoped_identifier)] @ann
                arguments: (annotation_argument_list
                  (element_value_pair
                    key: (identifier) @key
                    value: [(identifier) @value_expr (field_access) @value_expr (binary_expression) @value_expr (element_value_array_initializer [(identifier) (field_access) (binary_expression)] @value_expr)]))))) @node
          (method_declaration
            (modifiers
              (annotation
                name: [(identifier) (scoped_identifier)] @ann
                arguments: (annotation_argument_list [(identifier) @value_expr (field_access) @value_expr (binary_expression) @value_expr (element_value_array_initializer [(identifier) (field_access) (binary_expression)] @value_expr)])))
            name: (identifier) @member) @node
          (method_declaration
            (modifiers
              (annotation
                name: [(identifier) (scoped_identifier)] @ann
                arguments: (annotation_argument_list
                  (element_value_pair
                    key: (identifier) @key
                    value: [(identifier) @value_expr (field_access) @value_expr (binary_expression) @value_expr (element_value_array_initializer [(identifier) (field_access) (binary_expression)] @value_expr)]))))
            name: (identifier) @member) @node
        ]
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

const SPRING_TYPE_DECLARATION_PATTERNS = compilePatterns({
  name: 'java-spring-type-declaration',
  language: Java,
  patterns: [
    {
      meta: {},
      query: `
        [
          (class_declaration name: (identifier) @type_name) @type
          (interface_declaration name: (identifier) @type_name) @type
          (record_declaration name: (identifier) @type_name) @type
        ]
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// OpenFeign `@RequestLine` parsing (`parseRequestLine`), the RestTemplate and
// WebClient short-form verb maps, the `@*Exchange` verb map, `joinPath`, and the
// shared confidence/framework constants live in `spring-consumer-shared.ts` so
// the Java and Kotlin plugins emit identical contract IDs.

interface RestTemplateMeta {
  framework: 'spring-rest-template';
}

const REST_TEMPLATE_PATTERNS = compilePatterns({
  name: 'java-rest-template',
  language: Java,
  patterns: [
    {
      meta: { framework: 'spring-rest-template' },
      query: `
        (method_invocation
          object: (_) @obj
          name: (identifier) @method
          arguments: (argument_list . (_) @path))
      `,
    },
  ],
} satisfies LanguagePatterns<RestTemplateMeta>);

const REST_TEMPLATE_EXCHANGE_PATTERNS = compilePatterns({
  name: 'java-rest-template-exchange',
  language: Java,
  patterns: [
    {
      meta: { framework: 'spring-rest-template' },
      query: `
        (method_invocation
          object: (_) @obj
          name: (identifier) @method (#eq? @method "exchange")
          arguments: (argument_list
            . (_) @path
            (field_access
              object: (identifier) @httpMethodCls (#eq? @httpMethodCls "HttpMethod")
              field: (identifier) @http_method)))
      `,
    },
  ],
} satisfies LanguagePatterns<RestTemplateMeta>);

const WEB_CLIENT_SHORT_FORM_PATTERNS = compilePatterns({
  name: 'java-web-client-short-form',
  language: Java,
  patterns: [
    {
      meta: {},
      query: `
        (method_invocation
          object: (method_invocation
            object: (_) @obj
            name: (identifier) @verb (#match? @verb "^(get|post|put|delete|patch)$")
            arguments: (argument_list))
          name: (identifier) @uri_method (#eq? @uri_method "uri")
          arguments: (argument_list . (_) @path))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// ─── Consumer: WebClient long form `webClient.method(HttpMethod.X).uri("/y")` ─
// The fluent long form carries the verb as a `HttpMethod.X` field access through
// `.method(...)` and the path on a separate `.uri(...)` hop. A single structural
// query matches the whole chain (the same field-access shape used by
// REST_TEMPLATE_EXCHANGE_PATTERNS) — the earlier "intentionally deferred" note
// predated the Kotlin plugin proving the structural query is enough. Variable-
// bound verbs (`webClient.method(verb).uri(...)`) do NOT match: the value carries
// a bare `identifier`, not a `HttpMethod.X` field access — source-scan can't
// follow the binding (anti-overreach test pins this, parity with Kotlin).
const WEB_CLIENT_LONG_FORM_PATTERNS = compilePatterns({
  name: 'java-web-client-long-form',
  language: Java,
  patterns: [
    {
      meta: {},
      query: `
        (method_invocation
          object: (method_invocation
            object: (_) @obj
            name: (identifier) @method_call (#eq? @method_call "method")
            arguments: (argument_list
              (field_access
                object: (identifier) @httpMethodCls (#eq? @httpMethodCls "HttpMethod")
                field: (identifier) @verb)))
          name: (identifier) @uri_method (#eq? @uri_method "uri")
          arguments: (argument_list . (_) @path))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// ─── Consumer: OkHttp `Request.Builder()…url("path")` ─────────────────
// Match a bare `.url(...)` call on ANY receiver, capturing it as `@call`.
// `okHttpUrlRootsAtBuilder` (JS) then verifies the receiver chain bottoms out on
// `new Request.Builder()` — re-imposing the framework anchor while allowing
// builder calls BEFORE `.url()` (`new Request.Builder().addHeader(...).url("/x")`)
// that the old object-direct query dropped, and rejecting a `.url(...)` on an
// unrelated object. The verb is recovered by `inferOkHttpMethod` scanning the
// whole chain (java-static-path.ts).
const OK_HTTP_PATTERNS = compilePatterns({
  name: 'java-okhttp',
  language: Java,
  patterns: [
    {
      meta: {},
      query: `
        (method_invocation
          name: (identifier) @method (#eq? @method "url")
          arguments: (argument_list . (_) @path)) @call
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// Match a bare `.uri(URI.create(...))` call on ANY receiver, capturing it
// as `@call`. `httpClientUriRootsAtNewBuilder` (JS) verifies the chain includes
// `HttpRequest.newBuilder()` — allowing calls BEFORE `.uri()` (`.version(v)`
// `.uri(...)`) that the old object-direct query dropped, and rejecting a `.uri(...)`
// on an unrelated object (e.g. WebClient). The verb (a `.GET()/.POST()/.PUT()/`
// `.DELETE()/.HEAD()` helper, a `.method("VERB", body)` literal, or the bare-build
// default) is recovered by `inferHttpClientMethod` scanning the whole chain.
// Matching `.uri(...)` regardless of a trailing `.build()` mirrors the accepted
// OkHttp over-match posture.
const JAVA_HTTP_CLIENT_PATTERNS = compilePatterns({
  name: 'java-http-client',
  language: Java,
  patterns: [
    {
      meta: {},
      query: `
        (method_invocation
          name: (identifier) @uri_method (#eq? @uri_method "uri")
          arguments: (argument_list . (_) @path)) @call
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

// Constructor-arg form: `HttpRequest.newBuilder(uriExpr)` — the path is
// the `newBuilder(...)` argument, with no `.uri()` call. Captures the `newBuilder`
// call as `@call`; the emission skips it when a later `.uri(...)` overrides the
// constructor URI (`httpClientChainHasUriCall`), so the `.uri()` query owns that case.
const JAVA_HTTP_CLIENT_CTOR_PATTERNS = compilePatterns({
  name: 'java-http-client-ctor',
  language: Java,
  patterns: [
    {
      meta: {},
      query: `
        (method_invocation
          object: (identifier) @builderCls (#eq? @builderCls "HttpRequest")
          name: (identifier) @newBuilder (#eq? @newBuilder "newBuilder")
          arguments: (argument_list . (_) @path)) @call
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

const APACHE_HTTP_CLIENT_TO_HTTP: Record<string, string> = {
  HttpGet: 'GET',
  HttpPost: 'POST',
  HttpPut: 'PUT',
  HttpDelete: 'DELETE',
  HttpPatch: 'PATCH',
};

const APACHE_HTTP_CLIENT_PATTERNS = compilePatterns({
  name: 'java-apache-http-client',
  language: Java,
  patterns: [
    {
      meta: {},
      query: `
        (object_creation_expression
          type: (type_identifier) @type (#match? @type "^Http(Get|Post|Put|Delete|Patch)$")
          arguments: (argument_list . (_) @path))
      `,
    },
  ],
} satisfies LanguagePatterns<Record<string, never>>);

/**
 * Find the nearest enclosing interface declaration ancestor for a node, or
 * null if the node is top-level.
 */
function findEnclosingInterface(node: Parser.SyntaxNode): Parser.SyntaxNode | null {
  let cur: Parser.SyntaxNode | null = node.parent;
  while (cur) {
    if (cur.type === 'interface_declaration') return cur;
    cur = cur.parent;
  }
  return null;
}

function getNodeName(node: Parser.SyntaxNode): string | null {
  return node.childForFieldName('name')?.text ?? null;
}

// The statically-resolvable consumer path helpers (URI.create /
// UriComponentsBuilder resolution) and the OkHttp / HttpClient builder verb-walks
// (`inferOkHttpMethod` / `inferHttpClientMethod`) live in ./java-static-path.ts
// (#2268), shared with the RestTemplate, OkHttp, and HttpClient consumer loops.

interface MethodRouteAnnotation {
  methodNode: Parser.SyntaxNode;
  methodName: string | null;
  httpMethod: string;
  rawPath: string;
  /** OpenFeign's single effective verb; null means its contract is invalid/ambiguous. */
  feignHttpMethod?: string | null;
  /**
   * Non-literal path operands (constant ref or `+`-concat), captured when the
   * annotation value is not a string literal. Resolved against the repo-wide
   * Java constant map in scan(); a failed fold drops the route (skip floor).
   */
  pathOperands?: readonly Operand[];
}

interface RequestLineAnnotation {
  methodNode: Parser.SyntaxNode;
  methodName: string | null;
  parsed: { method: string; path: string };
}

interface RouteAnnotationScan {
  exchangeTypeAnnotations: Map<number, Parser.SyntaxNode>;
  mappingFor: ReturnType<typeof springTypeMappings>;
  /** Whether an annotation name binds to the framework's type (`springAnnotationBinder`). */
  bind: ReturnType<typeof springAnnotationBinder>;
  /** Resolved Spring shortcut/`@RequestMapping` routes — paths × verbs yield one entry each. */
  methodRoutes: MethodRouteAnnotation[];
  /** One entry per OpenFeign `@RequestLine` whose value parses to a verb + path. */
  requestLines: RequestLineAnnotation[];
  /** One entry per Spring HTTP Interface `@(Get|...)Exchange` method — always a consumer. */
  exchangeRoutes: {
    methodNode: Parser.SyntaxNode;
    httpMethod: string;
    pathArguments: Parser.SyntaxNode[];
  }[];
}

function feignMethod(methods: readonly string[]): string | null {
  if (methods.length !== 1) return null;
  return methods[0] === '*' ? 'GET' : methods[0];
}

/**
 * Resolve every Java route-defining annotation in a single tree-sitter pass.
 *
 * The generic `JAVA_ROUTE_ANNOTATION_PATTERNS` query yields one match per
 * annotation-carrying-a-string-argument on any class / interface / method. This
 * loop reads the annotation name and declaration kind to decide what each match
 * means, ignoring annotations it does not recognise. The HTTP verb map
 * (`METHOD_ANNOTATION_TO_HTTP`) and the `path`/`value` key filter
 * (`isRouteMemberKey`) live here rather than in the query (see its header).
 */
function annotationLookup(
  tree: Parser.Tree,
  file: string | undefined,
  context: unknown,
): AnnotationLookup | undefined {
  const annotations = (context as { annotations?: SpringAnnotationProject } | undefined)
    ?.annotations;
  return annotations && file !== undefined
    ? annotations.lookup(file, springProjectSources.java.packageOf(tree.rootNode))
    : undefined;
}

type MethodPath = Pick<MethodRouteAnnotation, 'rawPath' | 'pathOperands'>;

function capturedLiteral(node: Parser.SyntaxNode): string | null {
  const operands = parseJavaConstOperands(node);
  return operands?.length === 1 && operands[0].kind === 'literal' ? operands[0].value : null;
}

function capturedMethodPath(captures: CaptureMap): MethodPath | undefined {
  if (!isRouteMemberKey(captures.key)) return undefined;
  const literal = captures.value && capturedLiteral(captures.value);
  if (literal != null) return { rawPath: literal };
  // Only a constant expression that the repository can subsequently fold supplies a path.
  const pathOperands = parseJavaConstOperands(captures.value_expr);
  return pathOperands === null ? undefined : { rawPath: '', pathOperands };
}

function addMappedMethods(
  routes: MethodRouteAnnotation[],
  methodNode: Parser.SyntaxNode,
  methodName: string | null,
  verbs: readonly string[],
  path: MethodPath,
): void {
  const feignHttpMethod = feignMethod(verbs);
  for (const httpMethod of verbs)
    routes.push({ methodNode, methodName, httpMethod, ...path, feignHttpMethod });
}

function collectClientAnnotation(
  captures: CaptureMap,
  node: Parser.SyntaxNode,
  name: string,
  scan: RouteAnnotationScan,
): void {
  // Feign's single literal contains both verb and path. Its only named argument is value.
  if (node.type !== 'method_declaration' || name !== 'RequestLine' || !captures.value) return;
  if (captures.key && captures.key.text !== 'value') return;
  const rawPath = capturedLiteral(captures.value);
  if (rawPath === null) return;
  const parsed = parseRequestLine(rawPath);
  if (parsed)
    scan.requestLines.push({ methodNode: node, methodName: captures.member?.text ?? null, parsed });
}

function collectRouteAnnotation(
  captures: CaptureMap,
  scan: RouteAnnotationScan,
  methodsById: Map<number, readonly string[]>,
): void {
  const annotation = captures.ann?.parent;
  const node = captures.node;
  if (!annotation || !node || (!captures.value && !captures.value_expr)) return;
  if (scan.bind(annotation) === 'foreign') return;
  if (node.type === 'method_declaration') {
    let verbs = methodsById.get(annotation.id);
    if (!verbs) {
      verbs = mappingHttpMethods(annotation, scan.bind);
      methodsById.set(annotation.id, verbs);
    }
    if (verbs.length) {
      const path = capturedMethodPath(captures);
      if (path)
        addMappedMethods(scan.methodRoutes, node, captures.member?.text ?? null, verbs, path);
      return;
    }
  }
  collectClientAnnotation(captures, node, annotationName(annotation), scan);
}

function exchangePathArguments(annotation: Parser.SyntaxNode): Parser.SyntaxNode[] | null {
  // The binder already recovered the annotation name, including Unicode escapes.
  const args = annotation.childForFieldName('arguments');
  if (!args) return annotation.type === 'marker_annotation' ? [] : null;
  if (args.hasError) return null;
  return args.namedChildren.filter((arg) => {
    if (arg.isExtra) return false;
    const key = arg.childForFieldName('key');
    return !key || ['url', 'value'].includes(memberKeyName(key));
  });
}

function exchangeTypePrefix(
  annotation: Parser.SyntaxNode,
  resolve: (value: Parser.SyntaxNode) => string | null,
): string | null {
  const args = exchangePathArguments(annotation);
  return args && resolveExchangeAliases(args, resolve);
}

/** Spring resolves url and value as aliases for a single scalar on both types and methods. */
function resolveExchangeAliases(
  pathArguments: readonly Parser.SyntaxNode[],
  resolve: (value: Parser.SyntaxNode) => string | null,
): string | null {
  let prefix = '';
  for (const arg of pathArguments) {
    const value = arg.type === 'element_value_pair' ? arg.childForFieldName('value') : arg;
    if (!value) return null;
    const path = capturedLiteral(value) ?? resolve(value);
    if (path === null || path.includes('${') || path.includes('#{') || path.includes('\\'))
      return null;
    // The declared default is "". Only distinct non-default values conflict.
    if (path === '') continue;
    if (prefix !== '' && prefix !== path) return null;
    prefix = path;
  }
  return prefix;
}

function exchangeMethodArguments(
  annotation: Parser.SyntaxNode,
  name: string,
  bind: RouteAnnotationScan['bind'],
): Parser.SyntaxNode[] | null {
  if (!Object.hasOwn(EXCHANGE_ANNOTATION_TO_HTTP, name)) return null;
  const binding = bind(annotation);
  if (binding === 'foreign') return null;
  const args = exchangePathArguments(annotation);
  if (!args) return null;
  // An omitted URL implies a root route only for a known Spring annotation.
  return args.length || binding === 'spring' ? args : null;
}

function collectDefaultMethodRoutes(type: Parser.SyntaxNode, scan: RouteAnnotationScan): void {
  const exchange = declarationAnnotations(type).find(
    (annotation) =>
      annotationName(annotation) === 'HttpExchange' && scan.bind(annotation) !== 'foreign',
  );
  if (exchange) scan.exchangeTypeAnnotations.set(type.id, exchange);
  for (const method of collectDirectMethods(type)) {
    for (const annotation of declarationAnnotations(method)) {
      // A capture per literal would duplicate matching aliases and publish conflicting ones.
      // Keep the arguments together until the importer can resolve constant expressions.
      const name = annotationName(annotation);
      const pathArguments = exchangeMethodArguments(annotation, name, scan.bind);
      if (pathArguments) {
        scan.exchangeRoutes.push({
          methodNode: method,
          httpMethod: EXCHANGE_ANNOTATION_TO_HTTP[name],
          pathArguments,
        });
        continue;
      }
      if (annotationHasRouteMember(annotation)) continue;
      const verbs = mappingHttpMethods(annotation, scan.bind);
      if (!verbs.length) continue;
      addMappedMethods(scan.methodRoutes, method, getNodeName(method), verbs, { rawPath: '' });
    }
  }
}

function scanRouteAnnotations(tree: Parser.Tree, lookup?: AnnotationLookup): RouteAnnotationScan {
  const bind = springAnnotationBinder(tree.rootNode, lookup);
  const scan: RouteAnnotationScan = {
    mappingFor: springTypeMappings(bind),
    bind,
    exchangeTypeAnnotations: new Map(),
    methodRoutes: [],
    requestLines: [],
    exchangeRoutes: [],
  };
  const methodsById = new Map<number, readonly string[]>();
  for (const match of runCompiledPatterns(JAVA_ROUTE_ANNOTATION_PATTERNS, tree)) {
    collectRouteAnnotation(match.captures, scan, methodsById);
  }
  const classMethodsById = new Map<number, readonly string[]>();
  for (const match of runCompiledPatterns(SPRING_TYPE_DECLARATION_PATTERNS, tree)) {
    const type = match.captures.type;
    if (!type) continue;
    classMethodsById.set(type.id, typeRequestMethods(type, bind));
    collectDefaultMethodRoutes(type, scan);
  }
  scan.methodRoutes = scan.methodRoutes.flatMap((route) => {
    const type = springMethodOwner(route.methodNode);
    const verbs = (type && classMethodsById.get(type.id)) ?? ['*'];
    return intersectSpringHttpMethods(verbs, [route.httpMethod]).map((httpMethod) => ({
      ...route,
      httpMethod,
    }));
  });
  return scan;
}

type JavaRouteContext = { constants: RepoConstants; constantIndex: JavaConstantIndex };

function fileRouteConstants(
  tree: Parser.Tree,
  fileRel: string | undefined,
  javaCtx?: JavaRouteContext,
) {
  const effectiveFileRel = fileRel ?? '__local__.java';
  let foldConstants: RepoConstants | undefined;
  return (): RepoConstants | undefined => {
    if (foldConstants !== undefined) return foldConstants;
    if (!javaCtx?.constants) {
      try {
        const mc = extractJavaModuleConstants(tree);
        if (mc.literals.size > 0 || mc.exprs.size > 0) {
          foldConstants = new Map([[effectiveFileRel, mc]]);
          return foldConstants;
        }
      } catch {
        // ignore
      }
      return undefined;
    }
    foldConstants = javaCtx.constants;
    if (!fileRel || javaCtx.constants.has(fileRel)) return foldConstants;
    try {
      const mc = extractJavaModuleConstants(tree);
      // A file carrying ONLY wildcard static imports has an empty import
      // table pre-expansion — overlay it too, then materialize the promised
      // bindings against the repo map before it becomes a fold target.
      if (mc.imports.size > 0 || (mc.wildcardImports?.length ?? 0) > 0) {
        const merged = new Map(javaCtx.constants);
        expandJavaWildcardStaticImports(mc, fileRel, merged, javaCtx.constantIndex);
        merged.set(fileRel, mc);
        foldConstants = merged;
      }
    } catch {
      // fold falls back to the repo-wide map (imports stay unresolved)
    }
    return foldConstants;
  };
}

function inheritedMethodRoute(
  filePath: string,
  route: MethodRouteAnnotation,
  getConstants: () => RepoConstants | undefined,
): SharedSpringType['methods'][number]['routes'][number] {
  const method = route.httpMethod;
  if (!route.pathOperands) return { method, path: route.rawPath };
  const constants = getConstants();
  const path = constants && foldJavaOperands(filePath, route.pathOperands, constants);
  return path == null ? { method, pathOperands: route.pathOperands } : { method, path };
}

function routesForInheritance(
  filePath: string,
  scan: RouteAnnotationScan,
  getConstants: () => RepoConstants | undefined,
) {
  const routesByMethodId = new Map<number, SharedSpringType['methods'][number]['routes']>();
  for (const route of scan.methodRoutes) {
    // The inheritance pass cannot fold a class prefix against repository constants.
    const owner = findEnclosingClass(route.methodNode);
    if (owner && scan.mappingFor(owner).prefix?.paths.length === 0) continue;
    const routes = routesByMethodId.get(route.methodNode.id) ?? [];
    routes.push(inheritedMethodRoute(filePath, route, getConstants));
    routesByMethodId.set(route.methodNode.id, routes);
  }
  return routesByMethodId;
}

function collectSpringTypes(
  filePath: string,
  tree: Parser.Tree,
  context?: unknown,
): SharedSpringType[] {
  const scan = scanRouteAnnotations(tree, annotationLookup(tree, filePath, context));
  const getConstants = fileRouteConstants(tree, filePath, context as JavaRouteContext | undefined);
  const { bind, mappingFor } = scan;
  const routesByMethodId = routesForInheritance(filePath, scan, getConstants);
  const out: SharedSpringType[] = [];

  for (const match of runCompiledPatterns(SPRING_TYPE_DECLARATION_PATTERNS, tree)) {
    const typeNode = match.captures.type;
    const typeNameNode = match.captures.type_name;
    if (!typeNode || !typeNameNode) continue;
    const kind = typeNode.type === 'interface_declaration' ? 'interface' : 'class';
    const prefix = mappingFor(typeNode).prefix;
    const methods = collectDirectMethods(typeNode)
      .map((methodNode) => ({
        name: getNodeName(methodNode),
        routes: routesByMethodId.get(methodNode.id) ?? [],
      }))
      .filter((method): method is typeof method & { name: string } => method.name !== null);

    out.push({
      filePath,
      kind,
      name: declaredName(typeNode) ?? typeNameNode.text,
      classPrefixes: prefix?.paths ?? [],
      ...(prefix && !prefix.complete && { prefixUnreadable: true }),
      implementedInterfaces: kind === 'class' ? collectImplementedInterfaces(typeNode) : [],
      isController:
        kind === 'class' &&
        hasSpringAnnotation(typeNode, controllerAnnotations, bind) &&
        ownerServes(typeNode, mappingFor),
      methods,
    });
  }

  return out;
}

// The interface-based-controller inheritance algorithm is shared with kotlin.ts
// (`scanSpringInheritanceProject`); this collects the `SharedSpringType` view and
// delegates so Java and Kotlin emit byte-identical provider contracts.
interface JavaInheritanceFacts {
  filePath: string;
  types: SharedSpringType[];
  module?: ReturnType<typeof extractJavaModuleConstants>;
}

const JAVA_PROJECT_SCAN: HttpProjectScan<JavaInheritanceFacts> = {
  collect({ filePath, tree }, context) {
    const types = collectSpringTypes(filePath, tree, context);
    const deferred = types.some((type) =>
      type.methods.some((method) => method.routes.some((route) => route.pathOperands)),
    );
    // Import-only interfaces are absent from prepareRepo's constant-definition index.
    // Keep their imports while the tree is live so resolution can fold in the declaring scope.
    return deferred
      ? { filePath, types, module: extractJavaModuleConstants(tree) }
      : { filePath, types };
  },
  resolve(facts, context) {
    const repo = context as JavaRouteContext | undefined;
    const types = facts.flatMap((file) => file.types);
    if (!repo?.constants) return scanSpringInheritanceProject(types);
    const deferred = facts.filter((file) => file.module && !repo.constants.has(file.filePath));
    if (!deferred.length)
      return scanSpringInheritanceProject(types, (file, operands) =>
        foldJavaOperands(file, operands, repo.constants),
      );
    const constants = new Map(repo.constants);
    for (const { filePath, module } of deferred) {
      if (!module) continue;
      const local = { ...module, imports: new Map(module.imports) };
      expandJavaWildcardStaticImports(local, filePath, constants, repo.constantIndex);
      constants.set(filePath, local);
    }
    return scanSpringInheritanceProject(types, (file, operands) =>
      foldJavaOperands(file, operands, constants),
    );
  },
};

/** Whether the type `owner` can be a handler: a class always, a record and an enum by `nonClassOwnerServes`. */
function ownerServes(
  owner: Parser.SyntaxNode,
  mappingFor: ReturnType<typeof springTypeMappings>,
): boolean {
  return owner.type === 'class_declaration' || nonClassOwnerServes(owner, mappingFor(owner));
}

function directSpringDetections(
  route: MethodRouteAnnotation,
  path: string,
  mappingFor: ReturnType<typeof springTypeMappings>,
): HttpDetection[] {
  const owner = springMethodOwner(route.methodNode);
  if (!owner) return [];
  const mapping = mappingFor(owner);
  if (route.pathOperands && path === '' && !mapping.permitsEmptyFold) return [];
  if (owner.type === 'interface_declaration') {
    if (!mapping.isFeign || mapping.rejectedClient || !route.feignHttpMethod) return [];
    const method = route.feignHttpMethod;
    return (mapping.clientPrefix?.paths ?? ['']).map((prefix) => ({
      role: 'consumer',
      framework: OPENFEIGN_FRAMEWORK,
      method,
      path: joinPath(prefix, path),
      name: route.methodName,
      line: route.methodNode.startPosition.row + 1,
      confidence: FEIGN_CONFIDENCE,
    }));
  }
  if (!ownerServes(owner, mappingFor)) return [];
  return (mapping.prefix?.paths ?? ['']).map((prefix) => ({
    role: 'provider',
    framework: 'spring',
    method: route.httpMethod,
    path: springProviderPath(prefix, path),
    name: route.methodName,
    line: route.methodName ? route.methodNode.startPosition.row + 1 : undefined,
    confidence: 0.8,
  }));
}

const MAX_JAVA_HTTP_PATH_LENGTH = 2_048;

function boundedConsumerPath(path: string | null): string | null {
  return path !== null && path.length <= MAX_JAVA_HTTP_PATH_LENGTH ? path : null;
}

interface JavaInteger {
  value: bigint;
  bits: number;
}

// null is a dynamic identifier. undefined means the expression cannot be folded.
type ConcatOperand = string | JavaInteger | null;

function integerLiteral(node: Parser.SyntaxNode): JavaInteger | undefined {
  if (node.endIndex - node.startIndex > MAX_JAVA_HTTP_PATH_LENGTH) return undefined;
  const literal = node.text.replaceAll('_', '');
  const bits = /l$/i.test(literal) ? 64 : 32;
  const digits = literal.replace(/l$/i, '');
  const value = BigInt(node.type === 'octal_integer_literal' ? '0o' + digits.slice(1) : digits);
  // Non-decimal literals denote a bit pattern, including the sign bit. Decimal
  // literals here have no unary minus, so their magnitude must fit a signed value.
  const signed = BigInt.asIntN(bits, value);
  if (BigInt.asUintN(bits, value) !== value) return undefined;
  if (node.type === 'decimal_integer_literal' && signed !== value) return undefined;
  return { value: signed, bits };
}

function concatOperand(
  node: Parser.SyntaxNode,
  resolveReference: (node: Parser.SyntaxNode) => string | null,
): ConcatOperand | undefined {
  switch (node.type) {
    case 'string_literal':
      return unquoteLiteral(node.text) ?? undefined;
    case 'decimal_integer_literal':
    case 'hex_integer_literal':
    case 'octal_integer_literal':
    case 'binary_integer_literal':
      return integerLiteral(node);
    case 'identifier':
      return resolveReference(node);
    case 'field_access':
      return resolveReference(node) ?? undefined;
    default:
      return undefined;
  }
}

function flattenPlus(
  node: Parser.SyntaxNode,
  resolveReference: (node: Parser.SyntaxNode) => string | null,
): ConcatOperand[] | null {
  const pending = [node];
  const operands: ConcatOperand[] = [];
  for (let current = pending.pop(); current; current = pending.pop()) {
    if (current.type === 'binary_expression') {
      if (current.childForFieldName('operator')?.type !== '+') return null;
      const left = current.childForFieldName('left');
      const right = current.childForFieldName('right');
      if (!left || !right) return null;
      pending.push(right, left);
    } else {
      const operand = concatOperand(current, resolveReference);
      if (operand === undefined) return null;
      operands.push(operand);
    }
  }
  return operands;
}

function isInteger(operand: ConcatOperand): operand is JavaInteger {
  return operand !== null && typeof operand === 'object';
}

function addJavaIntegers(left: JavaInteger, right: JavaInteger): JavaInteger {
  const bits = Math.max(left.bits, right.bits);
  return { bits, value: BigInt.asIntN(bits, left.value + right.value) };
}

function concatTextParts(operands: ConcatOperand[]): (string | null)[] | null {
  // Java evaluates + left to right. Only the first String switches from
  // numeric addition to concatenation. An unknown numeric prefix is unsafe.
  const stringAt = operands.findIndex((op) => typeof op === 'string');
  if (stringAt < 0) return null;
  const prefix = operands.slice(0, stringAt);
  if (prefix.some(isInteger)) {
    if (!prefix.every(isInteger)) return null;
    const [first, ...rest] = prefix;
    const sum = rest.reduce((total, next) => addJavaIntegers(total, next), first);
    operands.splice(0, stringAt, sum.value.toString());
  }
  return operands.map((op) => (isInteger(op) ? op.value.toString() : op));
}

function renderConcatPath(operands: ConcatOperand[]): string | null {
  const parts = concatTextParts(operands);
  if (!parts?.some((part) => part?.includes('/'))) return null;
  let path = '';
  for (const [index, part] of parts.entries()) {
    if (part !== null) {
      path += part;
    } else if (
      path.endsWith('/') ||
      path.includes('?') ||
      (index === 0 && parts[1]?.startsWith('/'))
    ) {
      path += '${param}';
    } else {
      return null;
    }
  }
  return path;
}

export const JAVA_HTTP_PLUGIN: HttpLanguagePlugin = {
  name: 'java-http',
  language: Java,
  // routeCoverage intentionally LEFT at the default 'partial' (#2138 Part 2).
  // Graph ingestion and the source scan both publish a route per readable class
  // prefix; consumers of this plugin keep the source scan until the flip.
  // `hasConsumerSignals` below is kept ready for that flip.
  // Consumer signals this plugin's scan() can detect: RestTemplate / WebClient /
  // OkHttp / Java-HttpClient / Apache-HttpClient call sites, OpenFeign
  // (`@FeignClient` + `@RequestLine`) interfaces, and Spring 6 HTTP Interface
  // `@(Get|...)Exchange` / `@HttpExchange`. A provider-covered file containing
  // any of these must still be parsed so its consumer contracts are not dropped
  // (ingestion emits no FETCHES for Java). Conservative by design.
  hasConsumerSignals(content) {
    return /\brestTemplate\b|\bRestTemplate\b|\bwebClient\b|\bWebClient\b|Request\.Builder|HttpRequest|HttpMethod\.|new\s+Http(Get|Post|Put|Delete|Patch)\b|@RequestLine|@FeignClient|Exchange/.test(
      content,
    );
  },
  async prepareRepo(args) {
    // Build the repo-wide Java string-constant map once per extract() run
    // (mirrors the Python binding's cost-gated pre-pass). A cheap content
    // gate keeps literal-only repos at zero parses: only files containing a
    // `static final String` declaration are parsed for constants.
    try {
      // The orchestrator hands over a bare Parser (no language set yet);
      // bind Java explicitly — Python's prepareRepo does the same — otherwise
      // parseSourceSafe spins to its 15 s budget per file.
      args.parser.setLanguage(Java);
    } catch {
      // fall through: a parser that rejects binding cannot produce a constant
      // map; per-file try/catch below then skips everything harmlessly.
    }
    const constants = new Map<
      string,
      import('../../../ingestion/route-extractors/constant-resolver.js').ModuleConstants
    >();
    const annotations = new SpringAnnotationProject();
    const releaseTrees = args.releaseTrees ?? createTreeReleaser();
    await inSeries(args.files, async (rel) => {
      if (!rel.endsWith('.java')) return;
      try {
        const src = args.readFile(rel);
        // Cheap content gate: only constant-DEFINITION candidates get parsed
        // here (~hundreds of files). Import-only files (every controller)
        // are deliberately NOT parsed in this pass — scan() lazily extracts
        // the importing file's own import table from the tree it already
        // holds when a constant-referencing route actually needs the fold.
        // A gate that also matched `import ...;` would parse the entire
        // repository here (tens of thousands of files) just to build import
        // tables the fold can derive per-file on demand.
        //
        // The predicate is the SHARED one the ingestion provider uses, so the
        // two subsystems agree on which files define constants. Its previous
        // local spelling missed `final static String` and lowercase interface
        // names, and admitted an interface that ingestion's gate rejected.
        if (!src) return;
        const hasConstants = isJavaConstantFile(src);
        if (!hasConstants && !springProjectSources.java.mayDefine(src)) return;
        // Lets the previous iterations' dropped trees be freed.
        await releaseTrees();
        const tree = args.parseSource(args.parser, src);
        if (!tree) return;
        annotations.add(rel, structuredClone(springProjectSources.java.facts(tree.rootNode)));
        if (!hasConstants) return;
        // The context outlives this file; the clone copies the strings sliced
        // from its source, so they do not keep the whole source alive.
        const mc = structuredClone(extractJavaModuleConstants(tree));
        if (
          mc.literals.size > 0 ||
          mc.exprs.size > 0 ||
          mc.imports.size > 0 ||
          (mc.wildcardImports?.length ?? 0) > 0
        ) {
          constants.set(rel, mc);
        }
      } catch {
        // Per-file resilience: one unreadable/oversized/ill-formed file must
        // not forfeit the whole repo's constant map (a missing constants
        // class only degrades refs that pointed at it).
      }
    });
    // On-demand static imports (`import static a.b.C.*`) were recorded as
    // pending class FQNs during extraction; materialize their bare-name
    // bindings now that the whole map exists. A wildcard's target is itself
    // a constants file, so it is necessarily a map entry — anything else
    // degrades to the fold's skip floor. In-place: each entry is owned by
    // this map, and every file is expanded exactly once.
    const constantIndex = prepareJavaRouteConstants(constants);
    return { constants, constantIndex, annotations };
  },
  scan(tree, repoContext, fileRel) {
    const out: HttpDetection[] = [];
    const javaCtx = repoContext as JavaRouteContext | undefined;

    // ─── Spring providers + OpenFeign consumers (one query pass) ────
    // `scanRouteAnnotations` resolves every route-defining annotation —
    // class/interface prefixes, method shortcut/`@RequestMapping`s and native
    // `@RequestLine`s — from a single `matches()` pass over the tree.
    const { exchangeTypeAnnotations, mappingFor, methodRoutes, requestLines, exchangeRoutes } =
      scanRouteAnnotations(tree, annotationLookup(tree, fileRel, repoContext));

    // A `@(Get|...)Mapping` inside a `@FeignClient` interface is an OpenFeign
    // *consumer* (it describes a remote call); the same annotation inside a
    // class is a Spring *provider*. A mapping on a non-Feign interface has no
    // enclosing class and is dropped here — interface→controller inheritance is
    // handled by `projectScan`.
    // Lazy per-file constants view. prepareRepo only indexes constant-
    // DEFINING files (cheap gate); an importing controller is absent from
    // that map. When a route actually references a constant, extract THIS
    // file's import table from the tree scan() already holds (zero extra
    // parses) and overlay it for the fold. Files whose routes are all
    // literal — the overwhelming majority — never pay this cost.
    const effectiveFileRel = fileRel ?? '__local__.java';
    const getFoldConstants = fileRouteConstants(tree, fileRel, javaCtx);

    const getPackageName = (): string | null => {
      for (const child of tree.rootNode.namedChildren) {
        if (child.type === 'package_declaration') {
          const id = child.namedChildren.find(
            (c) => c.type === 'scoped_identifier' || c.type === 'identifier',
          );
          return id?.text ?? null;
        }
      }
      return null;
    };

    let consumerFoldConstants: RepoConstants | undefined;
    const getConsumerFoldConstants = (): RepoConstants | undefined => {
      if (consumerFoldConstants !== undefined) return consumerFoldConstants;
      const base = getFoldConstants();
      if (!base) return undefined;
      const pkg = getPackageName();
      if (!pkg || !javaCtx?.constantIndex) {
        consumerFoldConstants = base;
        return consumerFoldConstants;
      }
      const prefix = `${pkg}.`;
      const mc = base.get(effectiveFileRel);
      const extraImports = new Map(mc?.imports ?? []);
      let added = false;
      for (const [mod, targetKey] of javaCtx.constantIndex.byModule) {
        if (!targetKey || !mod.startsWith(prefix)) continue;
        const simple = mod.slice(prefix.length);
        if (!simple || simple.includes('.')) continue;
        if (!extraImports.has(simple)) {
          extraImports.set(simple, { module: mod, originalName: simple });
          added = true;
        }
      }
      if (!added) {
        consumerFoldConstants = base;
        return consumerFoldConstants;
      }
      const merged = new Map(base);
      merged.set(effectiveFileRel, {
        literals: mc?.literals ?? new Map(),
        exprs: mc?.exprs ?? new Map(),
        imports: extraImports,
        wildcardImports: mc?.wildcardImports,
      });
      consumerFoldConstants = merged;
      return consumerFoldConstants;
    };

    interface ResolveConsumerOptions {
      allowLambda?: boolean;
      allowHttpUrl?: boolean;
      /** `final` String locals declared so far in the scope being collected. */
      locals?: ReadonlyMap<string, string>;
    }

    const scopeVarsCache = new Map<number, Map<string, string>>();
    const findEnclosingScope = (node: Parser.SyntaxNode): Parser.SyntaxNode => {
      let cur: Parser.SyntaxNode | null = node.parent;
      while (cur) {
        if (
          cur.type === 'method_declaration' ||
          cur.type === 'constructor_declaration' ||
          cur.type === 'class_declaration'
        ) {
          return cur;
        }
        cur = cur.parent;
      }
      return tree.rootNode;
    };

    const getScopeVars = (node: Parser.SyntaxNode, depth: number): Map<string, string> => {
      if (depth > 8) return new Map();
      const scope = findEnclosingScope(node);
      const cached = scopeVarsCache.get(scope.id);
      if (cached) return cached;
      // Put placeholder first to prevent cyclic recursion across self-referential vars.
      const empty = new Map<string, string>();
      scopeVarsCache.set(scope.id, empty);
      let clsVars: Map<string, string> | undefined;
      if (scope.type !== 'class_declaration') {
        const cls = findEnclosingClass(scope);
        if (cls) {
          clsVars = getScopeVars(cls.namedChildren[0] ?? cls, depth + 1);
        }
      }
      const computed = collectScopeUriVars(
        scope,
        (initNode, locals) =>
          resolveConstOrConcat(initNode, { allowHttpUrl: true, locals }, depth + 1),
        clsVars,
      );
      scopeVarsCache.set(scope.id, computed);
      return computed;
    };

    const resolveConstant = (node: Parser.SyntaxNode): string | null => {
      const constants = getConsumerFoldConstants();
      if (!constants) return null;
      const operands = parseJavaConstOperands(node);
      if (!operands) return null;
      if (operands.length === 1 && operands[0].kind === 'ref') {
        // Keep a known oversized literal distinct from a dynamic identifier when
        // the general constant folder would discard it at its own length limit.
        const literal = constants.get(effectiveFileRel)?.literals.get(operands[0].name);
        if (literal && literal.length > MAX_JAVA_HTTP_PATH_LENGTH) return literal;
      }
      return foldJavaOperands(effectiveFileRel, operands, constants);
    };

    const resolveReference = (
      node: Parser.SyntaxNode,
      depth: number,
      locals?: ReadonlyMap<string, string>,
    ): string | null => {
      // A final local is read while its scope is still being collected; it hides a constant.
      const local = node.type === 'identifier' ? locals?.get(node.text) : undefined;
      if (local !== undefined) return local;
      // `this.x` names the field of the class around it, whatever hides the simple name `x`.
      const own = node.type === 'field_access' ? thisFieldOwner(node) : null;
      if (own)
        return getScopeVars(own.owner.namedChildren[0] ?? own.owner, depth).get(own.name) ?? null;
      // The innermost declaration of a simple name wins: a local, a parameter or a lambda,
      // catch or loop variable hides a constant field, and only a final variable with a
      // constant initializer is a constant variable (JLS 4.12.4), which the variable map records.
      const binding = node.type === 'identifier' ? bindingOfSimpleName(node) : null;
      if (binding?.kind === 'other-local') return null;
      if (binding?.kind === 'method-local') {
        return binding.scope.id === findEnclosingScope(node).id
          ? (getScopeVars(node, depth).get(node.text) ?? null)
          : null;
      }
      const folded = resolveConstant(node);
      if (folded !== null || node.type !== 'identifier') return folded;
      return getScopeVars(node, depth).get(node.text) ?? null;
    };

    const resolveConstOrConcat = (
      pathNode: Parser.SyntaxNode,
      opts: ResolveConsumerOptions = {},
      depth = 0,
    ): string | null => {
      if (depth > 16) return null;
      if (pathNode.type === 'string_literal') return unquoteLiteral(pathNode.text);
      const argResolver = (arg: Parser.SyntaxNode) => resolveConstOrConcat(arg, opts, depth + 1);
      const path =
        (opts.allowLambda ? extractWebClientUriBuilderLambdaPath(pathNode, argResolver) : null) ??
        (opts.allowHttpUrl ? extractOkHttpUrlExpression(pathNode, argResolver) : null) ??
        extractStaticPathExpression(pathNode, argResolver) ??
        resolveReference(pathNode, depth, opts.locals);
      if (path !== null || pathNode.type !== 'binary_expression') return path;
      const operands = flattenPlus(pathNode, (node) => resolveReference(node, depth, opts.locals));
      return operands && renderConcatPath(operands);
    };

    const resolveConsumerPath = (
      node: Parser.SyntaxNode,
      opts?: ResolveConsumerOptions,
    ): string | null => boundedConsumerPath(resolveConstOrConcat(node, opts));

    for (const route of methodRoutes) {
      let path = route.rawPath;
      if (route.pathOperands) {
        if (!javaCtx || !fileRel) continue;
        const resolved = foldJavaOperands(fileRel, route.pathOperands, getFoldConstants()!);
        if (resolved === null) continue;
        path = resolved;
      }
      out.push(...directSpringDetections(route, path, mappingFor));
    }

    // Native Feign also supports interfaces without the Spring Cloud client annotation.
    for (const requestLine of requestLines) {
      const enclosingInterface = springMethodOwner(requestLine.methodNode);
      if (enclosingInterface?.type !== 'interface_declaration') continue;
      const mapping = mappingFor(enclosingInterface);
      if (mapping.rejectedClient) continue;
      const base = mapping.isFeign ? mapping.clientPrefix : mapping.prefix;
      const prefixes = base?.paths ?? [''];
      for (const prefix of prefixes) {
        out.push({
          role: 'consumer',
          framework: OPENFEIGN_FRAMEWORK,
          method: requestLine.parsed.method,
          path: joinPath(prefix, requestLine.parsed.path),
          name: requestLine.methodName,
          line: requestLine.methodNode.startPosition.row + 1,
          confidence: REQUEST_LINE_CONFIDENCE,
        });
      }
    }

    // ─── Consumers: Spring HTTP Interface @(Get|...)Exchange ────────
    // Declarative client interfaces proxied by `HttpServiceProxyFactory`
    // (over RestClient / WebClient / RestTemplate). Always a consumer — no
    // provider ambiguity — with an optional type-level `@HttpExchange(url)`
    // prefix. The verb comes from the annotation name (`@GetExchange` → GET).
    const exchangePrefixes = new Map<number, string | null>();
    for (const [typeId, annotation] of exchangeTypeAnnotations) {
      exchangePrefixes.set(typeId, exchangeTypePrefix(annotation, resolveConstant));
    }
    for (const route of exchangeRoutes) {
      const enclosing =
        findEnclosingInterface(route.methodNode) ?? findEnclosingClass(route.methodNode);
      const prefix = enclosing ? exchangePrefixes.get(enclosing.id) : undefined;
      if (prefix === null) continue;
      const path = resolveExchangeAliases(route.pathArguments, resolveConstant);
      if (path === null) continue;
      out.push({
        role: 'consumer',
        framework: HTTP_INTERFACE_FRAMEWORK,
        method: route.httpMethod,
        path: springProviderPath(prefix ?? '', path),
        name: getNodeName(route.methodNode),
        line: route.methodNode.startPosition.row + 1,
        confidence: EXCHANGE_CONFIDENCE,
      });
    }

    // ─── Consumers: RestTemplate & WebClient (type-aware receivers) ─
    const resolveBaseUrlArg = (arg: Parser.SyntaxNode): string | null => resolveConstOrConcat(arg);
    const receivers = collectHttpClientReceivers(tree, resolveBaseUrlArg);

    const resolveWebClientPath = (
      objNode: Parser.SyntaxNode,
      pathNode: Parser.SyntaxNode,
    ): string | null => {
      const path = resolveConsumerPath(pathNode, { allowLambda: true });
      if (path === null || /^https?:\/\//i.test(path)) return path;
      const base = resolveWebClientReceiverBaseUrl(objNode, receivers, resolveBaseUrlArg);
      // A known oversized base must suppress the relative call, even when its own path is short.
      if (base && base.length > MAX_JAVA_HTTP_PATH_LENGTH) return null;
      return boundedConsumerPath(joinWebClientBaseAndPath(base, path));
    };

    for (const match of runCompiledPatterns(REST_TEMPLATE_PATTERNS, tree)) {
      const objNode = match.captures.obj;
      const methodNode = match.captures.method;
      const pathNode = match.captures.path;
      if (!methodNode || !pathNode) continue;
      if (!isRestTemplateReceiver(objNode, receivers)) continue;
      const httpMethod = REST_TEMPLATE_TO_HTTP[methodNode.text];
      if (!httpMethod) continue;
      const path = resolveConsumerPath(pathNode);
      if (path === null) continue;
      out.push({
        role: 'consumer',
        framework: 'spring-rest-template',
        method: httpMethod,
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    for (const match of runCompiledPatterns(REST_TEMPLATE_EXCHANGE_PATTERNS, tree)) {
      const objNode = match.captures.obj;
      const httpMethodNode = match.captures.http_method;
      const pathNode = match.captures.path;
      if (!httpMethodNode || !pathNode) continue;
      if (!isRestTemplateReceiver(objNode, receivers)) continue;
      const path = resolveConsumerPath(pathNode);
      if (path === null) continue;
      out.push({
        role: 'consumer',
        framework: 'spring-rest-template',
        method: httpMethodNode.text.toUpperCase(),
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    // ─── Consumers: WebClient.<verb>().uri("path") short form ────────
    // The long-form chain `wc.method(HttpMethod.X).uri("/x")` is handled
    // separately below by WEB_CLIENT_LONG_FORM_PATTERNS.
    for (const match of runCompiledPatterns(WEB_CLIENT_SHORT_FORM_PATTERNS, tree)) {
      const objNode = match.captures.obj;
      const verbNode = match.captures.verb;
      const pathNode = match.captures.path;
      if (!verbNode || !pathNode) continue;
      if (!isWebClientReceiver(objNode, receivers)) continue;
      const httpMethod = WEB_CLIENT_SHORT_TO_HTTP[verbNode.text];
      if (!httpMethod) continue;
      const path = resolveWebClientPath(objNode, pathNode);
      if (path === null) continue;
      out.push({
        role: 'consumer',
        framework: 'spring-web-client',
        method: httpMethod,
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    // ─── Consumers: WebClient.method(HttpMethod.X).uri("path") long form ─
    // The verb is captured as the literal `HttpMethod.X` field name; gate it on
    // the shared verb regex (HEAD/OPTIONS/TRACE excluded, matching the short
    // form). The short-form query requires an empty inner argument list, so it
    // cannot also fire on this chain — no double-emit.
    for (const match of runCompiledPatterns(WEB_CLIENT_LONG_FORM_PATTERNS, tree)) {
      const objNode = match.captures.obj;
      const verbNode = match.captures.verb;
      const pathNode = match.captures.path;
      if (!verbNode || !pathNode) continue;
      if (!isWebClientReceiver(objNode, receivers)) continue;
      const verbText = verbNode.text;
      if (!WEB_CLIENT_LONG_VERB_RE.test(verbText)) continue;
      const path = resolveWebClientPath(objNode, pathNode);
      if (path === null) continue;
      out.push({
        role: 'consumer',
        framework: 'spring-web-client',
        method: verbText,
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    // ─── Consumers: OkHttp Request.Builder().url("path") ────────────
    // Match any `.url(...)`, gate to chains rooting at `new Request.Builder()`
    // or a tracked `Request.Builder` variable, then recover the verb
    // (`.post()`/`.method("X")`) by scanning the builder chain.
    for (const match of runCompiledPatterns(OK_HTTP_PATTERNS, tree)) {
      const callNode = match.captures.call;
      const pathNode = match.captures.path;
      if (!callNode || !pathNode) continue;
      if (!okHttpUrlRootsAtBuilder(callNode, receivers)) continue;
      const path = resolveConsumerPath(pathNode, { allowHttpUrl: true });
      if (path === null) continue;
      const method = inferOkHttpMethod(callNode);
      // An explicit `.method(verb, …)` with a non-literal or empty verb is
      // unresolvable (null) — emit nothing rather than a wrong GET or an empty
      // `http::::/path` contract.
      if (!method) continue;
      out.push({
        role: 'consumer',
        framework: 'okhttp',
        method,
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.7,
      });
    }

    // ─── Consumers: Java HttpClient request builder ─────────────────
    // Match any `.uri(uriExpr)`, gate to chains including `HttpRequest`
    // `.newBuilder()` (so a call before `.uri()` is captured but an unrelated
    // `.uri()` is not); `inferHttpClientMethod` scans the chain for the verb — a
    // `.GET()/.POST()/.PUT()/.DELETE()/.HEAD()` helper, a `.method("VERB", body)`
    // literal, or the bare-build default GET. A variable-bound `.method(verb, …)`
    // is unresolvable → emit nothing. Mirrors the OkHttp loop above. The
    // constructor-arg form (`newBuilder(uriExpr)`, no `.uri()`) follows.
    for (const match of runCompiledPatterns(JAVA_HTTP_CLIENT_PATTERNS, tree)) {
      const callNode = match.captures.call;
      const pathNode = match.captures.path;
      if (!callNode || !pathNode) continue;
      if (!httpClientUriRootsAtNewBuilder(callNode)) continue;
      if (pathNode.type === 'string_literal') continue;
      const path = resolveConsumerPath(pathNode);
      if (path === null) continue;
      const method = inferHttpClientMethod(callNode);
      if (!method) continue;
      out.push({
        role: 'consumer',
        framework: 'java-http-client',
        method,
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.65,
      });
    }

    // Constructor-arg form: `HttpRequest.newBuilder(uriExpr)` with the
    // path in the constructor and no overriding `.uri(...)` later in the chain
    // (a later `.uri()` wins at runtime, so the loop above owns that case).
    for (const match of runCompiledPatterns(JAVA_HTTP_CLIENT_CTOR_PATTERNS, tree)) {
      const callNode = match.captures.call;
      const pathNode = match.captures.path;
      if (!callNode || !pathNode) continue;
      if (httpClientChainHasUriCall(callNode)) continue;
      if (pathNode.type === 'string_literal') continue;
      const path = resolveConsumerPath(pathNode);
      if (path === null) continue;
      const method = inferHttpClientMethod(callNode);
      if (!method) continue;
      out.push({
        role: 'consumer',
        framework: 'java-http-client',
        method,
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.65,
      });
    }

    // ─── Consumers: Apache HttpClient request constructors ──────────
    for (const match of runCompiledPatterns(APACHE_HTTP_CLIENT_PATTERNS, tree)) {
      const typeNode = match.captures.type;
      const pathNode = match.captures.path;
      if (!typeNode || !pathNode) continue;
      const httpMethod = APACHE_HTTP_CLIENT_TO_HTTP[typeNode.text];
      if (!httpMethod) continue;
      const path = resolveConsumerPath(pathNode);
      if (path === null) continue;
      out.push({
        role: 'consumer',
        framework: 'apache-http-client',
        method: httpMethod,
        path,
        name: null,
        line: pathNode.startPosition.row + 1,
        confidence: 0.65,
      });
    }

    return out;
  },
  projectScan: JAVA_PROJECT_SCAN,
};
