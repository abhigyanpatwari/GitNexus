/**
 * Shared Spring route-annotation primitives.
 *
 * These are the low-level building blocks the two Spring route extractors —
 * the ingestion-layer `route-extractors/spring.ts` (produces graph `Route`
 * nodes) and the group-layer `group/extractors/http-patterns/java.ts`
 * (produces cross-repo HTTP contracts) — would otherwise each maintain
 * independently. Centralising the annotation→method map, the enclosing-class
 * lookup, and the route-key filter keeps those semantics in one place so the
 * two extractors can't drift apart.
 *
 * This module lives in `ingestion/` (the lower layer); the group layer imports
 * from it, matching the existing `group → ingestion` dependency direction
 * (e.g. `group/extractors/include-extractor.ts` already imports
 * `ingestion/utils/suffix-index.ts`). It MUST NOT import anything from
 * `group/` to avoid a dependency cycle.
 */

import type Parser from 'tree-sitter';
import { parseSpringAnnotationArguments } from '../frameworks/spring/annotation-arguments.js';
import { springVendorPrefixes } from '../frameworks/spring/vendor-prefixes.js';

/**
 * Spring shortcut method-annotation → HTTP verb.
 *
 * `@RequestMapping` is intentionally absent: on a method it carries no implicit
 * verb (the verb lives in its `method = RequestMethod.X` attribute), and on a
 * class it is a URL prefix rather than a route. Callers handle `RequestMapping`
 * separately.
 */
export const METHOD_ANNOTATION_TO_HTTP: Record<string, string> = {
  GetMapping: 'GET',
  PostMapping: 'POST',
  PutMapping: 'PUT',
  DeleteMapping: 'DELETE',
  PatchMapping: 'PATCH',
};

/**
 * All recognised Spring mapping-annotation simple names (shortcut + base).
 * Sorted longest-first so {@link resolveSpringAnnotationAlias} prefers the most
 * specific suffix (e.g. `PostMapping` before any hypothetical shorter overlap).
 */
const SPRING_MAPPING_NAMES: readonly string[] = [
  ...Object.keys(METHOD_ANNOTATION_TO_HTTP),
  'RequestMapping',
].sort((a, b) => b.length - a.length);

/**
 * Resolve a REGISTERED vendor-derived Spring mapping annotation to its base.
 *
 * Vendor definitions often live in binary dependencies, so their Spring
 * meta-annotations cannot be inspected from repository source. Resolution uses
 * the conventional `<vendorPrefix><baseAnnotation>` name instead.
 *
 * Suffix matching alone accepted unrelated annotations (`@AuditPostMapping`
 * produced a phantom route — review P2). Resolution now requires the name to
 * be `<registeredPrefix><base>` with the prefix drawn from a small registry:
 * `Win` by default (Winning Health), extendable via
 * `GITNEXUS_SPRING_VENDOR_PREFIXES=Win,Acme,Other`. Changing the registry
 * invalidates persisted JVM route evidence on the next analysis. Exact-known
 * Spring annotation names return `undefined`; callers handle those directly.
 */
export function resolveSpringAnnotationAlias(annotationName: string): string | undefined {
  const registeredVendorPrefixes = springVendorPrefixes();
  for (const base of SPRING_MAPPING_NAMES) {
    if (annotationName.length > base.length && annotationName.endsWith(base)) {
      const prefix = annotationName.slice(0, annotationName.length - base.length);
      if (registeredVendorPrefixes.has(prefix)) {
        return base;
      }
    }
  }
  return undefined;
}

/**
 * Parse one `RequestMethod.X` literal or a Java `{…}` / Kotlin `[…]` array of
 * those literals.
 * An empty array is valid and means Spring's unrestricted/default method set.
 * Runtime expressions fail closed instead of producing a guessed route.
 */
function parseRequestMethodValues(value: string): readonly string[] | null {
  let trimmed = '';
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index];
    const next = value[index + 1];
    if (/\s/.test(char)) continue;
    if (char === '/' && next === '*') {
      const commentEnd = value.indexOf('*/', index + 2);
      if (commentEnd < 0) return null;
      index = commentEnd + 1;
      continue;
    }
    if (char === '/' && next === '/') {
      const lineEnd = value.slice(index + 2).search(/[\r\n]/);
      if (lineEnd < 0) return null;
      index += lineEnd + 1;
      continue;
    }
    trimmed += char;
  }
  const wrapped =
    (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
    (trimmed.startsWith('[') && trimmed.endsWith(']'));
  if (
    !wrapped &&
    (trimmed.startsWith('{') ||
      trimmed.startsWith('[') ||
      trimmed.endsWith('}') ||
      trimmed.endsWith(']'))
  ) {
    return null;
  }
  const body = wrapped ? trimmed.slice(1, -1).trim() : trimmed;
  if (body.length === 0) return [];
  if (!wrapped && body.includes(',')) return null;

  const methods: string[] = [];
  const parts = body.split(',');
  if (wrapped && parts[parts.length - 1].trim() === '') parts.pop();
  for (const rawPart of parts) {
    const part = rawPart.trim();
    const match =
      /^(?:(?:[A-Za-z_$][A-Za-z0-9_$]*\.)*RequestMethod\.)?(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE)$/.exec(
        part,
      );
    if (!match) return null;
    if (!methods.includes(match[1])) methods.push(match[1]);
  }
  return methods;
}

/**
 * Resolve a method-level Spring mapping annotation to its HTTP method(s).
 *
 * Shortcut annotations have one implicit verb. `@RequestMapping` may declare
 * one or more static `RequestMethod.X` values; when its `method` member is
 * absent or an empty array, `'*'` preserves Spring's method-agnostic semantics.
 * A present but non-static method expression yields no methods (fail closed).
 *
 * Vendor-derived aliases (e.g. `@WinPostMapping`) are resolved by suffix to
 * their base annotation before the above logic applies — see
 * {@link resolveSpringAnnotationAlias}.
 */
export function springAnnotationHttpMethods(
  annotationName: string,
  annotationText: string,
): readonly string[] {
  // Exact shortcut match (PostMapping → POST, etc.)
  const shortcut = METHOD_ANNOTATION_TO_HTTP[annotationName];
  if (shortcut) return [shortcut];

  // Resolve vendor alias by suffix (WinPostMapping → PostMapping, etc.)
  const base = resolveSpringAnnotationAlias(annotationName) ?? annotationName;

  // Alias of a shortcut annotation
  const aliasShortcut = METHOD_ANNOTATION_TO_HTTP[base];
  if (aliasShortcut) return [aliasShortcut];

  // Direct or aliased @RequestMapping: parse the method= attribute
  if (base !== 'RequestMapping') return [];

  const args = parseSpringAnnotationArguments(annotationText);
  if (args === null) return [];
  const methodArgs = args.filter((arg) => arg.name === 'method');
  if (methodArgs.length === 0) return ['*'];
  if (methodArgs.length !== 1) return [];

  const methods = parseRequestMethodValues(methodArgs[0].value);
  if (methods === null) return [];
  return methods.length > 0 ? methods : ['*'];
}

/**
 * True when an annotation name is a class-level request-mapping annotation —
 * either Spring's own `@RequestMapping` or a registered vendor alias that
 * resolves to it (`@WinRequestMapping`). Class-level handling in both the
 * group extractor and the ingestion route extractor routes through this
 * predicate so vendor aliases get the same prefix/constraint semantics as
 * the base annotation (review P1).
 */
export function isClassLevelMappingAnnotation(annotationName: string): boolean {
  if (annotationName === 'RequestMapping') return true;
  return resolveSpringAnnotationAlias(annotationName) === 'RequestMapping';
}

/** Intersect class- and method-level Spring mapping constraints. */
export function intersectSpringHttpMethods(
  classMethods: readonly string[],
  methodMethods: readonly string[],
): readonly string[] {
  if (classMethods.length === 0 || methodMethods.length === 0) return [];
  if (classMethods.includes('*')) return methodMethods;
  if (methodMethods.includes('*')) return classMethods;
  return methodMethods.filter((method) => classMethods.includes(method));
}

/**
 * A named annotation argument contributes a route only when its member key is
 * `path` or `value`; a positional argument (no key node) always qualifies.
 * Drops Spring's non-route string attributes (`produces`, `consumes`,
 * `headers`, `name`, `params`) that would otherwise be mis-read as routes.
 */
export function isRouteMemberKey(keyNode: Parser.SyntaxNode | undefined): boolean {
  if (!keyNode) return true;
  return keyNode.text === 'path' || keyNode.text === 'value';
}

/**
 * Find the nearest enclosing `class_declaration` ancestor for a node, or null
 * if the node is top-level. Tree-sitter's `SyntaxNode.parent` walks one level
 * at a time.
 */
export function findEnclosingClass(node: Parser.SyntaxNode): Parser.SyntaxNode | null {
  let cur: Parser.SyntaxNode | null = node.parent;
  while (cur) {
    if (cur.type === 'class_declaration') return cur;
    cur = cur.parent;
  }
  return null;
}

/**
 * Find the nearest enclosing Java type declaration (class OR interface) for a
 * node, reporting its kind. Used by the ingestion route extractor to tell an
 * interface-declared `@*Mapping` (handled by the cross-file inheritance pass,
 * #2288) apart from a concrete class route, and by the type collector.
 */
export function findEnclosingType(
  node: Parser.SyntaxNode,
): { node: Parser.SyntaxNode; kind: 'class' | 'interface' } | null {
  let cur: Parser.SyntaxNode | null = node.parent;
  while (cur) {
    if (cur.type === 'class_declaration') return { node: cur, kind: 'class' };
    if (cur.type === 'interface_declaration') return { node: cur, kind: 'interface' };
    cur = cur.parent;
  }
  return null;
}

/** Every Java declaration that owns methods and can carry a type-level mapping. */
const JAVA_TYPE_DECLARATIONS = new Set([
  'class_declaration',
  'interface_declaration',
  'record_declaration',
  'enum_declaration',
  'annotation_type_declaration',
]);

/**
 * The nearest enclosing Java type declaration of ANY kind. Unlike
 * `findEnclosingClass`/`findEnclosingType`, a record or enum is not skipped,
 * so a method in a record nested in a controller reports the record.
 */
export function findNearestTypeDeclaration(node: Parser.SyntaxNode): Parser.SyntaxNode | null {
  let cur: Parser.SyntaxNode | null = node.parent;
  while (cur) {
    if (JAVA_TYPE_DECLARATIONS.has(cur.type)) return cur;
    cur = cur.parent;
  }
  return null;
}

/**
 * How a type-level prefix is spelled, read from the AST rather than from the
 * route queries' capture shapes:
 * - `none`: no prefix member (no annotation, or one without a positional,
 *   `value` or `path` argument, or an empty array);
 * - `literal`: one string literal;
 * - `literalArray`: an array of string literals only;
 * - `mixed`: an array with literal and non-literal elements;
 * - `unknown`: anything else (constant, concat, parenthesized, ternary, …).
 */
export type TypePrefixSpelling = 'none' | 'literal' | 'literalArray' | 'mixed' | 'unknown';

function typeAnnotations(typeNode: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const modifiers = typeNode.namedChildren.find((child) => child.type === 'modifiers');
  if (!modifiers) return [];
  return modifiers.namedChildren.filter(
    (child) => child.type === 'annotation' || child.type === 'marker_annotation',
  );
}

function annotationSimpleName(annotation: Parser.SyntaxNode): string {
  const name = annotation.childForFieldName('name')?.text ?? '';
  return name.split('.').pop() ?? name;
}

const isCommentNode = (node: Parser.SyntaxNode): boolean =>
  node.type === 'line_comment' || node.type === 'block_comment';

/** Argument values of an annotation whose member key passes `isMember`. */
function annotationMemberValues(
  annotation: Parser.SyntaxNode,
  isMember: (key: Parser.SyntaxNode | undefined) => boolean,
): Parser.SyntaxNode[] {
  const args = annotation.childForFieldName('arguments');
  if (!args) return [];
  const out: Parser.SyntaxNode[] = [];
  for (const child of args.namedChildren) {
    if (isCommentNode(child)) continue;
    if (child.type !== 'element_value_pair') {
      if (isMember(undefined)) out.push(child);
      continue;
    }
    const value = child.childForFieldName('value');
    if (value && isMember(child.childForFieldName('key') ?? undefined)) out.push(value);
  }
  return out;
}

const isPrefixLiteral = (node: Parser.SyntaxNode): boolean =>
  node.type === 'string_literal' && unquoteSpringLiteral(node.text) !== null;

/**
 * The prefix elements one member value spells: an array's elements (comments
 * skipped), or the value itself.
 */
function prefixElements(value: Parser.SyntaxNode): readonly Parser.SyntaxNode[] {
  if (value.type !== 'element_value_array_initializer') return [value];
  return value.namedChildren.filter((element) => !isCommentNode(element));
}

function spellingFromCounts(literals: number, others: number, array: boolean): TypePrefixSpelling {
  if (literals === 0 && others === 0) return 'none';
  if (others === 0) return array || literals > 1 ? 'literalArray' : 'literal';
  return literals > 0 ? 'mixed' : 'unknown';
}

function classifyPrefixValues(values: readonly Parser.SyntaxNode[]): TypePrefixSpelling {
  const elements = values.flatMap(prefixElements);
  const literals = elements.filter(isPrefixLiteral).length;
  const array = values.some((value) => value.type === 'element_value_array_initializer');
  return spellingFromCounts(literals, elements.length - literals, array);
}

/** How the type's class-level `@RequestMapping` prefix is spelled. */
export function classifyTypeMapping(typeNode: Parser.SyntaxNode): TypePrefixSpelling {
  const values = typeAnnotations(typeNode)
    .filter((annotation) => isClassLevelMappingAnnotation(annotationSimpleName(annotation)))
    .flatMap((annotation) => annotationMemberValues(annotation, isRouteMemberKey));
  return classifyPrefixValues(values);
}

/** How the type's OpenFeign `@FeignClient(path)` prefix is spelled. */
export function classifyFeignClientPath(typeNode: Parser.SyntaxNode): TypePrefixSpelling {
  const values = typeAnnotations(typeNode)
    .filter((annotation) => annotationSimpleName(annotation) === 'FeignClient')
    .flatMap((annotation) => annotationMemberValues(annotation, (key) => key?.text === 'path'));
  return classifyPrefixValues(values);
}

/**
 * Whether a type spells a prefix member at all: a class-level mapping with a
 * positional, `value` or `path` argument, or an `@FeignClient(path)`. A mapping
 * that only sets `produces`, `method`, … is not a prefix.
 */
export function hasTypeLevelPrefix(typeNode: Parser.SyntaxNode): boolean {
  return classifyTypeMapping(typeNode) !== 'none' || classifyFeignClientPath(typeNode) !== 'none';
}

/**
 * Strip enclosing quotes from a tree-sitter string-literal node's text.
 * Handles single / double / template (backtick) quotes and triple-quoted
 * strings. Mirrors the safer semantics of the group layer's `unquoteLiteral`:
 * returns `null` for empty / nullish input so callers can uniformly skip
 * captures whose value is missing, and returns the text unchanged when it
 * carries no recognisable surrounding quotes (some grammars expose string
 * content without quotes already).
 */
export function unquoteSpringLiteral(raw: string): string | null {
  if (!raw) return null;

  if (
    (raw.startsWith('"""') && raw.endsWith('"""')) ||
    (raw.startsWith("'''") && raw.endsWith("'''"))
  ) {
    return raw.slice(3, -3);
  }

  const first = raw[0];
  const last = raw[raw.length - 1];
  if ((first === '"' || first === "'" || first === '`') && last === first && raw.length >= 2) {
    return raw.slice(1, -1);
  }

  return raw;
}

/**
 * Join a class/interface-level prefix and a method-level path into a single
 * URL path: strip leading/trailing slashes on the prefix and leading slashes
 * on the method path, then ensure exactly one slash between them.
 *
 * Lives here (the lower shared layer) so the ingestion route extractor and the
 * group-layer Spring/Kotlin plugins join prefixes identically; the group
 * `spring-consumer-shared.ts` re-exports it for its existing importers.
 */
export function joinPath(prefix: string, methodPath: string): string {
  const cleanPrefix = prefix.replace(/^\/+/, '').replace(/\/+$/, '');
  const cleanSub = methodPath.replace(/^\/+/, '');
  if (!cleanPrefix) return `/${cleanSub}`;
  return `/${cleanPrefix}/${cleanSub}`;
}

/**
 * Join a controller's own class prefix with a route inherited from an interface
 * (interface-based controllers, #1743). The inherited path already has the
 * interface's own class prefix (`inheritedOwnerPrefix`) baked in; when the
 * controller repeats that same prefix we must NOT prepend it twice (#2057).
 */
export function joinInheritedSpringPath(
  controllerPrefix: string,
  inheritedPath: string,
  inheritedOwnerPrefix = '',
): string {
  const joined = joinPath(controllerPrefix, inheritedPath);
  const cleanPrefix = controllerPrefix.replace(/^\/+/, '').replace(/\/+$/, '');
  const cleanOwnerPrefix = inheritedOwnerPrefix.replace(/^\/+/, '').replace(/\/+$/, '');
  const cleanInherited = inheritedPath.replace(/^\/+/, '');
  if (!cleanPrefix) return joined;
  if (
    cleanPrefix === cleanOwnerPrefix &&
    (cleanInherited === cleanPrefix || cleanInherited.startsWith(`${cleanPrefix}/`))
  ) {
    return `/${cleanInherited}`;
  }
  return joined;
}

/**
 * Language-agnostic view of a Spring class/interface that each extractor's
 * grammar-specific collector produces. The interface-based-controller
 * inheritance algorithm (`resolveInheritedSpringRoutes`) operates only on this
 * shape, so the ingestion route extractor and the group Java/Kotlin plugins
 * share one algorithm and cannot drift.
 *
 * `methods[].routes` carry only `{ method, path }` — the interface's own class
 * prefix is applied *inside* `resolveInheritedSpringRoutes` (it is not part of
 * the collector's output).
 */
export interface SharedSpringType {
  filePath: string;
  kind: 'class' | 'interface';
  name: string;
  /** Class-level `@RequestMapping` prefixes — one per array element. */
  classPrefixes: string[];
  implementedInterfaces: string[];
  isController: boolean;
  methods: Array<{ name: string; routes: Array<{ method: string; path: string }> }>;
}

/** One provider route a concrete controller inherits from an interface. */
interface InheritedSpringRoute {
  /** File of the implementing controller (where the route should be attributed). */
  filePath: string;
  /** Name of the controller method that inherits the route. */
  methodName: string;
  method: string;
  path: string;
}

/**
 * An interface route with its own class prefix already baked in. `ownerPrefix`
 * records that prefix so the controller side avoids doubling it (#2057).
 */
interface IntermediateRoute {
  method: string;
  path: string;
  ownerPrefix: string;
}

/**
 * Resolve interface-based-controller provider routes (#1743): a concrete
 * `@RestController`/`@Controller` class inherits the `@(Get|...)Mapping` routes
 * declared on the interface it implements. Pure and language-agnostic — shared
 * by the ingestion route extractor and the group Java/Kotlin plugins so all
 * three emit the same inherited routes.
 *
 * An interface name that resolves to two distinct interfaces is ambiguous and
 * its routes are dropped (the `null` marker). The controller's own class
 * prefix(es) cross-product the inherited routes; `joinInheritedSpringPath`
 * avoids doubling a prefix the interface already baked in (#2057). Duplicate
 * `(method, path)` results per controller method are de-duped.
 */
export function resolveInheritedSpringRoutes(types: SharedSpringType[]): InheritedSpringRoute[] {
  // interface name → (method name → routes). `null` marks an ambiguous
  // (duplicated) interface name. `IntermediateRoute` is declared at module scope.
  const interfaceRoutes = new Map<string, Map<string, IntermediateRoute[]> | null>();
  for (const type of types) {
    if (type.kind !== 'interface') continue;
    if (interfaceRoutes.has(type.name)) {
      interfaceRoutes.set(type.name, null);
      continue;
    }
    const prefixes = type.classPrefixes.length ? type.classPrefixes : [''];
    const methodMap = new Map<string, IntermediateRoute[]>();
    for (const method of type.methods) {
      // Cross-product the interface's class prefixes with each method route, so a
      // multi-element `@RequestMapping(["/a","/b"])` interface yields N bindings.
      const routes = method.routes.flatMap((route) =>
        prefixes.map((prefix) => ({
          method: route.method,
          path: prefix ? joinPath(prefix, route.path) : route.path,
          ownerPrefix: prefix,
        })),
      );
      if (routes.length > 0) methodMap.set(method.name, routes);
    }
    interfaceRoutes.set(type.name, methodMap);
  }

  const out: InheritedSpringRoute[] = [];
  for (const type of types) {
    if (type.kind !== 'class' || !type.isController) continue;
    // Cross-product the controller's own class prefixes with each inherited
    // route; `['']` keeps the common no-prefix controller emitting the
    // interface path unchanged.
    const controllerPrefixes = type.classPrefixes.length ? type.classPrefixes : [''];
    for (const method of type.methods) {
      if (method.routes.length > 0) continue; // own @*Mapping → already a provider
      const inherited = type.implementedInterfaces.flatMap((iface) => {
        const routeMap = interfaceRoutes.get(iface);
        if (!routeMap) return [];
        const routes = routeMap.get(method.name) ?? [];
        return routes.flatMap((route) =>
          controllerPrefixes.map((controllerPrefix) => ({
            method: route.method,
            path: joinInheritedSpringPath(controllerPrefix, route.path, route.ownerPrefix),
          })),
        );
      });
      const seen = new Set<string>();
      for (const route of inherited) {
        const key = `${route.method} ${route.path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({
          filePath: type.filePath,
          methodName: method.name,
          method: route.method,
          path: route.path,
        });
      }
    }
  }

  return out;
}
