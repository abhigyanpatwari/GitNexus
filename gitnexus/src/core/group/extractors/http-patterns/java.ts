import { inSeries } from '../../../../lib/utils.js';
import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import { createTreeReleaser } from '../../../tree-sitter/native-tree-release.js';
import {
  compilePatterns,
  runCompiledPatterns,
  unquoteLiteral,
  type LanguagePatterns,
} from '../tree-sitter-scanner.js';
import {
  springAnnotationHttpMethods,
  intersectSpringHttpMethods,
  isRouteMemberKey,
  findEnclosingClass,
  isClassLevelMappingAnnotation,
  joinPath,
  type SharedSpringType,
} from '../../../ingestion/route-extractors/spring-shared.js';
import {
  REST_TEMPLATE_TO_HTTP,
  WEB_CLIENT_SHORT_TO_HTTP,
  WEB_CLIENT_LONG_VERB_RE,
  EXCHANGE_ANNOTATION_TO_HTTP,
  parseRequestLine,
  pushPrefix,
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
// `@org.springframework…GetMapping("/x")`); the for-loop normalizes the name to
// its trailing segment via `simpleName` before discriminating. This is a node-
// type widening only — the query stays predicate-free, so it does NOT reintroduce
// the bucket hazard above, and a simple name maps to itself so existing Java
// contracts are unchanged (only previously-unmatched FQN annotations gain
// routes). This brings Java to parity with the Kotlin plugin, whose grammar
// already matches FQN route annotations.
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
                arguments: (annotation_argument_list [(identifier) @value_expr (field_access) @value_expr (binary_expression) @value_expr])))) @node
          (class_declaration
            (modifiers
              (annotation
                name: [(identifier) (scoped_identifier)] @ann
                arguments: (annotation_argument_list
                  (element_value_pair
                    key: (identifier) @key
                    value: [(identifier) @value_expr (field_access) @value_expr (binary_expression) @value_expr]))))) @node
          (method_declaration
            (modifiers
              (annotation
                name: [(identifier) (scoped_identifier)] @ann
                arguments: (annotation_argument_list [(identifier) @value_expr (field_access) @value_expr (binary_expression) @value_expr])))
            name: (identifier) @member) @node
          (method_declaration
            (modifiers
              (annotation
                name: [(identifier) (scoped_identifier)] @ann
                arguments: (annotation_argument_list
                  (element_value_pair
                    key: (identifier) @key
                    value: [(identifier) @value_expr (field_access) @value_expr (binary_expression) @value_expr]))))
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

/**
 * Trailing segment of a possibly fully-qualified annotation name
 * (`org.springframework.web.bind.annotation.GetMapping` → `GetMapping`). The
 * route query binds `@ann` to either an `identifier` (simple) or a
 * `scoped_identifier` (FQN); normalizing here lets the one for-loop discriminate
 * on the simple name in both cases. A simple name maps to itself, so this never
 * changes how a non-FQN annotation is classified.
 */
function simpleName(text: string): string {
  return text.split('.').pop() ?? text;
}

function declarationAnnotations(node: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const modifiers = node.namedChildren.find((child) => child.type === 'modifiers');
  if (!modifiers) return [];
  return modifiers.namedChildren.filter(
    (child) => child.type === 'annotation' || child.type === 'marker_annotation',
  );
}

function annotationHasRouteMember(annotation: Parser.SyntaxNode): boolean {
  const args = annotation.childForFieldName('arguments');
  if (!args) return false;
  for (const child of args.namedChildren) {
    if (child.type !== 'element_value_pair') return true;
    const key = child.childForFieldName('key');
    if (isRouteMemberKey(key ?? undefined)) return true;
  }
  return false;
}

function typeRequestMethods(typeNode: Parser.SyntaxNode): readonly string[] {
  const mappings = declarationAnnotations(typeNode).filter((annotation) =>
    isClassLevelMappingAnnotation(simpleName(annotation.childForFieldName('name')?.text ?? '')),
  );
  if (mappings.length === 0) return ['*'];
  if (mappings.length !== 1) return [];
  return springAnnotationHttpMethods(
    simpleName(mappings[0].childForFieldName('name')?.text ?? 'RequestMapping'),
    mappings[0].text,
  );
}

function hasAnnotation(node: Parser.SyntaxNode, names: string | readonly string[]): boolean {
  const modifiers = node.namedChildren.find((child) => child.type === 'modifiers');
  if (!modifiers) return false;
  const allowed = new Set(typeof names === 'string' ? [names] : names);
  const stack = [...modifiers.namedChildren];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const annotationName = cur.childForFieldName('name')?.text ?? '';
    if (
      (cur.type === 'annotation' || cur.type === 'marker_annotation') &&
      (allowed.has(annotationName) || allowed.has(simpleName(annotationName)))
    ) {
      return true;
    }
    stack.push(...cur.namedChildren);
  }
  return false;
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
  pathOperands?: readonly import('../../../ingestion/route-extractors/constant-resolver.js').Operand[];
}

interface RequestLineAnnotation {
  methodNode: Parser.SyntaxNode;
  methodName: string | null;
  parsed: { method: string; path: string };
}

interface RouteAnnotationScan {
  /** Spring `@RequestMapping` URL prefixes per class/interface node id (one per array element). */
  prefixByTypeId: Map<number, string[]>;
  /** OpenFeign interface prefixes per interface node id; `@FeignClient(path)` wins over `@RequestMapping`. */
  feignPrefixByInterfaceId: Map<number, string[]>;
  /** Spring HTTP Interface `@HttpExchange(url|value)` type-level prefixes per class/interface node id. */
  httpExchangePrefixByTypeId: Map<number, string[]>;
  /**
   * Class node ids whose `@RequestMapping` prefix is a constant reference or
   * concat rather than a literal. Folding a TYPE-level prefix would need the
   * repo constant map inside `scanRouteAnnotations`, which has no access to it,
   * so `scan()` suppresses every method route under such a class instead of
   * emitting it with the prefix silently dropped (a wrong path, not a missing
   * one). Ingestion's `extractSpringRoutes` applies the identical rule — R4
   * parity.
   */
  typesWithUnfoldablePrefix: Set<number>;
  /** Resolved Spring shortcut/`@RequestMapping` routes — paths × verbs yield one entry each. */
  methodRoutes: MethodRouteAnnotation[];
  /** One entry per OpenFeign `@RequestLine` whose value parses to a verb + path. */
  requestLines: RequestLineAnnotation[];
  /** One entry per Spring HTTP Interface `@(Get|...)Exchange` method — always a consumer. */
  exchangeRoutes: MethodRouteAnnotation[];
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
function scanRouteAnnotations(tree: Parser.Tree): RouteAnnotationScan {
  const matches = runCompiledPatterns(JAVA_ROUTE_ANNOTATION_PATTERNS, tree);

  // The two prefix maps intentionally diverge for the same interface node:
  // `prefixByTypeId` feeds the Spring *provider* path (class prefix +
  // collectSpringTypes cross-file inheritance), while `feignPrefixByInterfaceId`
  // feeds the OpenFeign *consumer* path in scan(). An interface carrying both
  // `@RequestMapping` and `@FeignClient(path)` lands a different value in each.
  const prefixByTypeId = new Map<number, string[]>();
  const typesWithUnfoldablePrefix = new Set<number>();
  const feignPrefixByInterfaceId = new Map<number, string[]>();
  const httpExchangePrefixByTypeId = new Map<number, string[]>();
  const methodRoutes: MethodRouteAnnotation[] = [];
  const requestLines: RequestLineAnnotation[] = [];
  const exchangeRoutes: MethodRouteAnnotation[] = [];
  const httpMethodsByAnnotationId = new Map<number, readonly string[]>();
  // Interface `@RequestMapping` prefixes rank below `@FeignClient(path)`;
  // collect them and apply only after the FeignClient pass below.
  const interfaceRequestMappingPrefixes: Array<{ id: number; prefix: string }> = [];
  // `pushPrefix` (the de-duping accumulator) is shared from
  // spring-consumer-shared.ts so Java and Kotlin build prefix maps identically.

  for (const { captures } of matches) {
    const annNode = captures.ann;
    const node = captures.node;
    const valueNode = captures.value;
    // A non-literal annotation value (constant ref / `+`-concat) is captured
    // as @value_expr instead of @value — one of the two must be present.
    const valueExprNode = captures.value_expr;
    if (!annNode || !node || (!valueNode && !valueExprNode)) continue;
    // Discrimination is on the trailing segment only (`simpleName`), so a
    // non-Spring annotation whose last segment collides with a route annotation
    // (e.g. `@com.evil.GetMapping("/x")`) is treated as a route. This is the
    // same accepted trailing-segment trade-off `hasAnnotation` already makes and
    // the intended parity with the Kotlin plugin — package-origin gating would
    // break that parity and is deliberately not done.
    const ann = simpleName(annNode.text);
    const keyNode = captures.key; // undefined for the positional shape

    if (node.type === 'method_declaration') {
      // Method-level: a Spring shortcut/`@RequestMapping` route, or native `@RequestLine`.
      const annotationNode = annNode.parent;
      if (!annotationNode) continue;
      let httpMethods = httpMethodsByAnnotationId.get(annotationNode.id);
      if (!httpMethods) {
        httpMethods = springAnnotationHttpMethods(ann, annotationNode.text);
        httpMethodsByAnnotationId.set(annotationNode.id, httpMethods);
      }
      if (httpMethods.length > 0) {
        const feignHttpMethod =
          httpMethods.length === 1 ? (httpMethods[0] === '*' ? 'GET' : httpMethods[0]) : null;
        if (!isRouteMemberKey(keyNode)) continue;
        const rawPath = valueNode ? unquoteLiteral(valueNode.text) : null;
        if (rawPath !== null) {
          for (const httpMethod of httpMethods) {
            methodRoutes.push({
              methodNode: node,
              methodName: captures.member?.text ?? null,
              httpMethod,
              rawPath,
              feignHttpMethod,
            });
          }
        } else {
          // Non-literal path (a constant reference or `+`-concatenation).
          // Defer to scan(): the fold needs the repo-wide constant map built
          // by prepareRepo. Capture the operand list now; resolution happens
          // in scan() against JavaRepoContext, and an unresolvable operand
          // list leaves the route skipped (KTD5 skip floor).
          const operands = parseJavaConstOperands(valueExprNode);
          if (operands !== null) {
            for (const httpMethod of httpMethods) {
              methodRoutes.push({
                methodNode: node,
                methodName: captures.member?.text ?? null,
                httpMethod,
                rawPath: '',
                feignHttpMethod,
                pathOperands: operands,
              });
            }
          }
        }
      } else if (ann === 'RequestLine') {
        // Feign packs verb + path in one literal; its only named argument is `value`.
        if (keyNode && keyNode.text !== 'value') continue;
        // A constant-valued `@RequestLine` arrives as @value_expr, not @value —
        // `valueNode` is undefined in that shape. Skip rather than dereference
        // (constant folding for Feign verb+path literals is out of scope here).
        if (!valueNode) continue;
        const raw = unquoteLiteral(valueNode.text);
        const parsed = raw !== null ? parseRequestLine(raw) : null;
        if (parsed) {
          requestLines.push({
            methodNode: node,
            methodName: captures.member?.text ?? null,
            parsed,
          });
        }
      } else if (EXCHANGE_ANNOTATION_TO_HTTP[ann]) {
        // Spring 6 HTTP Interface `@(Get|...)Exchange` — the path lives in the
        // `url` or `value` attribute (or positionally); other attributes
        // (`accept`, `contentType`, …) are not routes.
        if (keyNode && keyNode.text !== 'url' && keyNode.text !== 'value') continue;
        const rawPath = valueNode ? unquoteLiteral(valueNode.text) : null;
        if (rawPath !== null) {
          exchangeRoutes.push({
            methodNode: node,
            methodName: captures.member?.text ?? null,
            httpMethod: EXCHANGE_ANNOTATION_TO_HTTP[ann],
            rawPath,
          });
        }
      }
      continue;
    }

    // Type-level (class or interface): a Spring `@RequestMapping` URL prefix, or
    // — on an interface — an OpenFeign `@FeignClient(path = "...")` prefix.
    if (isClassLevelMappingAnnotation(ann)) {
      if (!isRouteMemberKey(keyNode)) continue;
      if (!valueNode) {
        // Constant-valued class prefix — see `typesWithUnfoldablePrefix`.
        typesWithUnfoldablePrefix.add(node.id);
        continue;
      }
      const prefix = unquoteLiteral(valueNode.text);
      if (prefix !== null) {
        pushPrefix(prefixByTypeId, node.id, prefix);
        if (node.type === 'interface_declaration') {
          interfaceRequestMappingPrefixes.push({ id: node.id, prefix });
        }
      }
    } else if (ann === 'FeignClient' && node.type === 'interface_declaration') {
      // Feign's `name`/`value` identify a service, not a path — only `path` is a prefix.
      if (!keyNode || keyNode.text !== 'path') continue;
      const prefix = valueNode ? unquoteLiteral(valueNode.text) : null;
      if (prefix !== null) pushPrefix(feignPrefixByInterfaceId, node.id, prefix);
    } else if (ann === 'HttpExchange') {
      // Spring HTTP Interface type-level prefix: the path lives in `url`/`value`
      // (or positionally). Applies to its `@(Get|...)Exchange` consumer methods.
      if (keyNode && keyNode.text !== 'url' && keyNode.text !== 'value') continue;
      const prefix = valueNode ? unquoteLiteral(valueNode.text) : null;
      if (prefix !== null) pushPrefix(httpExchangePrefixByTypeId, node.id, prefix);
    }
  }

  const classHttpMethodsByTypeId = new Map<number, readonly string[]>();
  for (const match of runCompiledPatterns(SPRING_TYPE_DECLARATION_PATTERNS, tree)) {
    const typeNode = match.captures.type;
    if (!typeNode) continue;
    const classMethods = typeRequestMethods(typeNode);
    classHttpMethodsByTypeId.set(typeNode.id, classMethods);
    for (const methodNode of collectDirectMethods(typeNode)) {
      for (const annotationNode of declarationAnnotations(methodNode)) {
        if (annotationHasRouteMember(annotationNode)) continue;
        const ann = simpleName(annotationNode.childForFieldName('name')?.text ?? '');
        const httpMethods = springAnnotationHttpMethods(ann, annotationNode.text);
        if (httpMethods.length === 0) continue;
        const feignHttpMethod =
          httpMethods.length === 1 ? (httpMethods[0] === '*' ? 'GET' : httpMethods[0]) : null;
        for (const httpMethod of httpMethods) {
          methodRoutes.push({
            methodNode,
            methodName: getNodeName(methodNode),
            httpMethod,
            rawPath: '',
            feignHttpMethod,
          });
        }
      }
    }
  }

  const constrainedMethodRoutes = methodRoutes.flatMap((route) => {
    const typeNode =
      findEnclosingInterface(route.methodNode) ?? findEnclosingClass(route.methodNode);
    const classMethods = typeNode ? (classHttpMethodsByTypeId.get(typeNode.id) ?? ['*']) : ['*'];
    return intersectSpringHttpMethods(classMethods, [route.httpMethod]).map((httpMethod) => ({
      ...route,
      httpMethod,
    }));
  });

  // `@RequestMapping` on a Feign interface is the fallback prefix, but only when
  // the interface has no `@FeignClient(path)` of its own (path wins).
  for (const { id, prefix } of interfaceRequestMappingPrefixes) {
    if (!feignPrefixByInterfaceId.has(id)) pushPrefix(feignPrefixByInterfaceId, id, prefix);
  }

  return {
    prefixByTypeId,
    typesWithUnfoldablePrefix,
    feignPrefixByInterfaceId,
    httpExchangePrefixByTypeId,
    methodRoutes: constrainedMethodRoutes,
    requestLines,
    exchangeRoutes,
  };
}

function collectDirectMethods(typeNode: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = [];
  const visit = (node: Parser.SyntaxNode): void => {
    for (const child of node.namedChildren) {
      if (child.type === 'method_declaration') {
        out.push(child);
        continue;
      }
      if (
        child !== typeNode &&
        (child.type === 'class_declaration' || child.type === 'interface_declaration')
      ) {
        continue;
      }
      visit(child);
    }
  };
  visit(typeNode);
  return out;
}

function collectImplementedInterfaces(typeNode: Parser.SyntaxNode): string[] {
  const interfacesNode = typeNode.childForFieldName('interfaces');
  if (!interfacesNode) return [];
  const out: string[] = [];
  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'type_identifier' || node.type === 'scoped_type_identifier') {
      out.push(node.text.split('.').pop() ?? node.text);
      return;
    }
    for (const child of node.namedChildren) visit(child);
  };
  visit(interfacesNode);
  return out;
}

function collectSpringTypes(filePath: string, tree: Parser.Tree): SharedSpringType[] {
  const { prefixByTypeId, typesWithUnfoldablePrefix, methodRoutes } = scanRouteAnnotations(tree);
  const routesByMethodId = new Map<number, Array<{ method: string; path: string }>>();
  for (const route of methodRoutes) {
    // Constant-valued class prefix: no single prefix string exists here, so the
    // inheritance view would publish this route unprefixed. Skip — same rule as
    // scan() and as ingestion (R4 parity).
    const owner = findEnclosingClass(route.methodNode);
    if (owner && typesWithUnfoldablePrefix.has(owner.id)) continue;
    // A constant-referencing route still carries `rawPath: ''` here — folding
    // happens in scan() against the repo constant map, which this
    // inheritance-view collector has no access to. Emitting it as an empty
    // path would publish `POST /`-shaped noise into the shared type view;
    // skip instead (ingestion keeps the same skip floor — R4 parity).
    if (route.pathOperands) continue;
    const routes = routesByMethodId.get(route.methodNode.id) ?? [];
    routes.push({ method: route.httpMethod, path: route.rawPath });
    routesByMethodId.set(route.methodNode.id, routes);
  }
  const out: SharedSpringType[] = [];

  for (const match of runCompiledPatterns(SPRING_TYPE_DECLARATION_PATTERNS, tree)) {
    const typeNode = match.captures.type;
    const typeNameNode = match.captures.type_name;
    if (!typeNode || !typeNameNode) continue;
    const kind = typeNode.type === 'interface_declaration' ? 'interface' : 'class';
    const methods = collectDirectMethods(typeNode)
      .map((methodNode) => ({
        name: getNodeName(methodNode),
        routes: routesByMethodId.get(methodNode.id) ?? [],
      }))
      .filter(
        (method): method is { name: string; routes: Array<{ method: string; path: string }> } =>
          method.name !== null,
      );

    out.push({
      filePath,
      kind,
      name: typeNameNode.text,
      classPrefixes: prefixByTypeId.get(typeNode.id) ?? [],
      implementedInterfaces: kind === 'class' ? collectImplementedInterfaces(typeNode) : [],
      isController: kind === 'class' && hasAnnotation(typeNode, ['RestController', 'Controller']),
      methods,
    });
  }

  return out;
}

// The interface-based-controller inheritance algorithm is shared with kotlin.ts
// (`scanSpringInheritanceProject`); this collects the `SharedSpringType` view and
// delegates so Java and Kotlin emit byte-identical provider contracts.
const JAVA_PROJECT_SCAN: HttpProjectScan<SharedSpringType[]> = {
  collect: ({ filePath, tree }) => collectSpringTypes(filePath, tree),
  resolve: (facts) => scanSpringInheritanceProject(facts.flat()),
};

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
  // The graph provider set is a strict *subset* of this scan()'s provider set —
  // ingestion does NOT emit a Route node for a method-level array route nested
  // under a class-level array-form `@RequestMapping` (ingestion suppresses it
  // rather than drop the prefix; bare/scalar-prefixed array methods ARE now
  // emitted — see #2280). Interface-inherited Spring routes ARE now emitted by
  // ingestion (#2288), and same-URL multi-verb routes are now per-`(method,url)`
  // Route nodes (#2289), so they are no longer coverage gaps. Declaring
  // 'complete' here would let the parse-skip drop the remaining group-only
  // providers (the array-prefix gap above). Java flips to 'complete' only once
  // ingestion provider extraction matches this scan — class-level array-form
  // prefix support is the final follow-up tracked in #2280.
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
        if (!src || !isJavaConstantFile(src)) {
          return;
        }
        // Lets the previous iterations' dropped trees be freed.
        await releaseTrees();
        const tree = args.parseSource(args.parser, src);
        if (!tree) return;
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
    return { constants, constantIndex };
  },
  scan(tree, repoContext, fileRel) {
    const out: HttpDetection[] = [];
    const javaCtx = repoContext as
      | { constants: RepoConstants; constantIndex: JavaConstantIndex }
      | undefined;

    // ─── Spring providers + OpenFeign consumers (one query pass) ────
    // `scanRouteAnnotations` resolves every route-defining annotation —
    // class/interface prefixes, method shortcut/`@RequestMapping`s and native
    // `@RequestLine`s — from a single `matches()` pass over the tree.
    const {
      prefixByTypeId,
      typesWithUnfoldablePrefix,
      feignPrefixByInterfaceId,
      httpExchangePrefixByTypeId,
      methodRoutes,
      requestLines,
      exchangeRoutes,
    } = scanRouteAnnotations(tree);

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
    let foldConstants: RepoConstants | undefined;
    const getFoldConstants = (): RepoConstants | undefined => {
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
      // A constant-valued CLASS prefix cannot be folded here, so every method
      // route under such a class is suppressed rather than emitted at a wrong
      // (unprefixed) path — the same rule `classesWithArrayPrefix` already
      // encodes for the array form, and the same rule ingestion applies.
      const owner = findEnclosingClass(route.methodNode);
      if (owner && typesWithUnfoldablePrefix.has(owner.id)) continue;
      // Non-literal route path: fold the operand list against the repo-wide
      // constant map. Skip (never a guessed path) when the fold fails or the
      // repo context is absent (context-less fallback scanning).
      if (route.pathOperands && javaCtx && fileRel) {
        const resolved = foldJavaOperands(fileRel, route.pathOperands, getFoldConstants()!);
        if (resolved === null) continue;
        route.rawPath = resolved;
      } else if (route.pathOperands) {
        continue;
      }
      const enclosingInterface = findEnclosingInterface(route.methodNode);
      if (enclosingInterface && hasAnnotation(enclosingInterface, 'FeignClient')) {
        if (!route.feignHttpMethod) continue;
        const prefixes = feignPrefixByInterfaceId.get(enclosingInterface.id) ?? [''];
        for (const prefix of prefixes) {
          out.push({
            role: 'consumer',
            framework: OPENFEIGN_FRAMEWORK,
            method: route.feignHttpMethod,
            path: joinPath(prefix, route.rawPath),
            name: route.methodName,
            line: route.methodNode.startPosition.row + 1,
            confidence: FEIGN_CONFIDENCE,
          });
        }
        continue;
      }
      const enclosingClass = findEnclosingClass(route.methodNode);
      if (!enclosingClass) continue;
      // A multi-element class `@RequestMapping({"/a","/b"})` registers the method
      // under each prefix — emit one provider per (prefix × this route).
      const prefixes = prefixByTypeId.get(enclosingClass.id) ?? [''];
      for (const prefix of prefixes) {
        out.push({
          role: 'provider',
          framework: 'spring',
          method: route.httpMethod,
          path: springProviderPath(prefix, route.rawPath),
          name: route.methodName,
          // Spring providers are named controller methods resolved BY NAME, so
          // `line` is inert — a named provider never falls through to line-span
          // containment. Gate it on a present name so a (grammar-impossible)
          // nameless provider degrades to file-level rather than resolving by
          // containment to the enclosing class. Wired for consumer-emit parity
          // and a future inline DSL.
          line: route.methodName ? route.methodNode.startPosition.row + 1 : undefined,
          confidence: 0.8,
        });
      }
    }

    // Native OpenFeign `@RequestLine("METHOD /path")`. Method-level only and
    // always declared on an interface (Feign builds a proxy from the interface).
    // We do NOT require an enclosing `@FeignClient`: `@RequestLine` is a core
    // `feign.*` annotation used with `Feign.builder()`, whereas `@FeignClient`
    // is the Spring Cloud variant that uses Spring MVC annotations instead — the
    // two are effectively mutually exclusive, so requiring `@FeignClient` here
    // would miss the annotation's primary use. The `RequestLine` name is itself
    // a strong, framework-specific signal, so a structural interface check is
    // enough to keep false positives away. A `@FeignClient(path=...)` prefix is
    // still applied when present (rare, but harmless).
    for (const requestLine of requestLines) {
      const enclosingInterface = findEnclosingInterface(requestLine.methodNode);
      if (!enclosingInterface) continue;
      const prefixes = feignPrefixByInterfaceId.get(enclosingInterface.id) ?? [''];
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
    for (const route of exchangeRoutes) {
      const enclosing =
        findEnclosingInterface(route.methodNode) ?? findEnclosingClass(route.methodNode);
      const prefixes = enclosing ? (httpExchangePrefixByTypeId.get(enclosing.id) ?? ['']) : [''];
      for (const prefix of prefixes) {
        out.push({
          role: 'consumer',
          framework: HTTP_INTERFACE_FRAMEWORK,
          method: route.httpMethod,
          path: joinPath(prefix, route.rawPath),
          name: route.methodName,
          line: route.methodNode.startPosition.row + 1,
          confidence: EXCHANGE_CONFIDENCE,
        });
      }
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
