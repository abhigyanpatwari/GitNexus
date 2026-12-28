/**
 * Shared Spring route-annotation primitives.
 *
 * These are the low-level building blocks the two Spring route extractors —
 * the Spring ingestion provider (produces graph `Route`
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
import type { Operand } from './constant-resolver.js';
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

const WEB = 'org.springframework.web.bind.annotation';
const SERVICE = 'org.springframework.web.service.annotation';
const FEIGN_CLIENT = [
  'org.springframework.cloud.openfeign',
  'org.springframework.cloud.netflix.feign',
];

/**
 * A proven framework annotation keeps its canonical name when the source uses an alias.
 * A foreign annotation is excluded. Without binding evidence the readers use the written name.
 */
export type SpringAnnotationBinding =
  | 'spring'
  | 'foreign'
  | 'unproven'
  | { readonly springName: string };

export function boundSpringAnnotationName(
  binding: SpringAnnotationBinding,
  written: string,
): string | undefined {
  if (binding === 'foreign') return undefined;
  return typeof binding === 'string' ? written : binding.springName;
}

/** The packages that declare each annotation the route extractors recognise by name. */
const HOMES = new Map<string, readonly string[]>([
  ...[
    'RequestMapping',
    'GetMapping',
    'PostMapping',
    'PutMapping',
    'DeleteMapping',
    'PatchMapping',
    'RestController',
  ].map((name): [string, readonly string[]] => [name, [WEB]]),
  ['Controller', ['org.springframework.stereotype']],
  ['FeignClient', FEIGN_CLIENT],
  ['RequestLine', ['feign']],
  ...[
    'HttpExchange',
    'GetExchange',
    'PostExchange',
    'PutExchange',
    'DeleteExchange',
    'PatchExchange',
  ].map((name): [string, readonly string[]] => [name, [SERVICE]]),
]);

/** The packages that declare the Spring or Feign annotation `name`, or undefined for any other name. */
export function springAnnotationHomes(name: string): readonly string[] | undefined {
  return HOMES.get(name);
}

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

// Spring preserves the type-level pattern verbatim when the method adds no path.
export function springProviderPath(prefix: string, methodPath: string): string {
  if (methodPath !== '') return joinPath(prefix, methodPath);
  return prefix.startsWith('/') ? prefix : `/${prefix}`;
}

/** Match the method reader's source spelling for escaped regexes in
 * {variable:pattern}. Ordinary Java string escapes still need decoding. */
function unsupportedPathEscape(path: string): boolean {
  if (!path.includes('\\')) return false;
  let depth = 0;
  let pattern = false;
  let i = 0;
  while (i < path.length) {
    const char = path[i++];
    if (char === '{') depth++;
    else if (char === '}' && depth > 0) {
      depth--;
      if (!depth) pattern = false;
    } else if (char === ':' && depth === 1) pattern = true;
    else if (char === '\\') {
      if (!pattern || path[i] !== '\\') return true;
      i++;
    }
  }
  return depth !== 0;
}

/** A type-level path the index can publish routes under, or null when it cannot read it. */
export function readableSpringPrefix(path: string | null | undefined): string | null {
  // A property placeholder or SpEL expression needs the application's value resolver.
  if (path == null || path.includes('${') || path.includes('#{') || unsupportedPathEscape(path))
    return null;
  return path;
}

/**
 * Language-agnostic view of a Spring class/interface that each extractor's
 * grammar-specific collector produces. The interface-based-controller
 * inheritance algorithm (`resolveInheritedSpringRoutes`) operates only on this
 * shape, so the ingestion route extractor and the group Java/Kotlin plugins
 * share one algorithm and cannot drift.
 *
 * A method path can be a literal or constant operands scoped to the declaring
 * file, and so can a class prefix. The project pass folds the operands before it joins them.
 */
export interface SharedSpringType {
  filePath: string;
  /** Start offsets identify the exact first-pass declarations during a partial rescan. */
  startIndex?: number;
  kind: 'class' | 'interface';
  name: string;
  /** Class-level `@RequestMapping` prefixes — one per array element. */
  classPrefixes: string[];
  /** Constant arms of that mapping, for the project pass to fold in the declaring file. */
  classPrefixOperands?: readonly (readonly Operand[])[];
  /**
   * The class-level mapping carries an arm that is not a readable literal (a constant, a
   * placeholder). `classPrefixes` holds the readable arms, a folded constant among them: the
   * type publishes inherited routes under those, and none when no arm is readable, since a
   * route published without its prefix is one the application does not serve.
   */
  prefixUnreadable?: boolean;
  /** An explicit mapping settles the prefix. A composed mapping can hide
   * it. With neither, an implementing controller defers to its interface. */
  emptyFoldPrefix?: 'resolved' | 'unresolved';
  implementedInterfaces: string[];
  isController: boolean;
  methods: Array<{
    name: string;
    startIndex?: number;
    routes: Array<{ method: string } & SpringMethodPath>;
  }>;
}

export type SpringMethodPath =
  | { path: string; pathOperands?: never }
  | { path?: never; pathOperands: readonly Operand[] };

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
 * An interface route with its method path still separate from `ownerPrefix`, the
 * interface's class prefix, which a controller with its own mapping does not use.
 */
interface IntermediateRoute {
  method: string;
  path: string;
  ownerPrefix: string;
  emptyFoldPrefix?: SharedSpringType['emptyFoldPrefix'];
}

/** A prefix the collector could not read at all: every arm of it is unreadable. */
function noReadablePrefix(type: SharedSpringType): boolean {
  return type.prefixUnreadable === true && type.classPrefixes.length === 0;
}

type FoldInheritedPath = (declaringFile: string, operands: readonly Operand[]) => string | null;

function withFoldedPrefixes(
  type: SharedSpringType,
  foldPath: FoldInheritedPath | undefined,
): SharedSpringType {
  if (!type.classPrefixOperands || !foldPath) return type;
  const folded = type.classPrefixOperands
    .map((operands) => readableSpringPrefix(foldPath(type.filePath, operands)))
    .filter((path) => path !== null);
  return { ...type, classPrefixes: [...type.classPrefixes, ...folded] };
}

function routesByInterfaceMethod(type: SharedSpringType, foldPath?: FoldInheritedPath) {
  const prefixes = type.classPrefixes.length ? type.classPrefixes : [''];
  const methodMap = new Map<string, IntermediateRoute[]>();
  for (const method of type.methods) {
    // Cross-product the interface's class prefixes with each method route, so a
    // multi-element `@RequestMapping(["/a","/b"])` interface yields N bindings.
    const routes = method.routes.flatMap((route) => {
      const path = route.pathOperands ? foldPath?.(type.filePath, route.pathOperands) : route.path;
      if (path == null) return [];
      const emptyFoldPrefix =
        route.pathOperands && path === '' ? (type.emptyFoldPrefix ?? 'resolved') : undefined;
      return prefixes.map((ownerPrefix) => ({
        method: route.method,
        path,
        ownerPrefix,
        emptyFoldPrefix,
      }));
    });
    if (routes.length > 0) methodMap.set(method.name, routes);
  }
  return methodMap;
}

function indexInterfaceRoutes(types: readonly SharedSpringType[], foldPath?: FoldInheritedPath) {
  // interface name → (method name → routes). `null` marks an ambiguous
  // (duplicated) interface name. `IntermediateRoute` is declared at module scope.
  const interfaceRoutes = new Map<string, Map<string, IntermediateRoute[]> | null>();
  for (const type of types) {
    if (type.kind !== 'interface') continue;
    if (interfaceRoutes.has(type.name)) {
      interfaceRoutes.set(type.name, null);
      continue;
    }
    if (noReadablePrefix(type)) {
      interfaceRoutes.set(type.name, new Map());
      continue;
    }
    interfaceRoutes.set(type.name, routesByInterfaceMethod(type, foldPath));
  }
  return interfaceRoutes;
}

function inheritedRoutesForMethod(
  controller: SharedSpringType,
  methodName: string,
  interfaceRoutes: ReturnType<typeof indexInterfaceRoutes>,
) {
  // Spring reads one type-level mapping per handler, the controller's own before
  // the interface's, and never joins the two (#4541).
  const ownPrefixes = controller.classPrefixes.length ? controller.classPrefixes : [''];
  const hasOwnMapping =
    controller.classPrefixes.length > 0 || controller.emptyFoldPrefix === 'resolved';
  return controller.implementedInterfaces.flatMap((iface) => {
    const routeMap = interfaceRoutes.get(iface);
    if (!routeMap) return [];
    const routes = routeMap.get(methodName) ?? [];
    return routes.flatMap((route) => {
      if (
        route.emptyFoldPrefix &&
        (controller.emptyFoldPrefix ?? route.emptyFoldPrefix) === 'unresolved'
      )
        return [];
      const prefixes = hasOwnMapping ? ownPrefixes : [route.ownerPrefix];
      return prefixes.map((prefix) => ({
        method: route.method,
        path: springProviderPath(prefix, route.path),
      }));
    });
  });
}

function inheritedControllerRoutes(
  type: SharedSpringType,
  interfaceRoutes: ReturnType<typeof indexInterfaceRoutes>,
) {
  const out: InheritedSpringRoute[] = [];
  for (const method of type.methods) {
    if (method.routes.length > 0) continue; // own @*Mapping → already a provider
    const inherited = inheritedRoutesForMethod(type, method.name, interfaceRoutes);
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
  return out;
}

/**
 * Resolve interface-based-controller provider routes (#1743): a concrete
 * `@RestController`/`@Controller` class inherits the `@(Get|...)Mapping` routes
 * declared on the interface it implements. Pure and language-agnostic — shared
 * by the ingestion route extractor and the group Java/Kotlin plugins so all
 * three emit the same inherited routes.
 *
 * An interface name that resolves to two distinct interfaces is ambiguous and
 * its routes are dropped (the `null` marker). A controller with its own
 * class-level mapping publishes the inherited routes under that mapping only;
 * the interface's prefix applies when the controller has none (#4541). Duplicate
 * `(method, path)` results per controller method are de-duped.
 */
export function resolveInheritedSpringRoutes(
  types: SharedSpringType[],
  foldPath?: FoldInheritedPath,
): InheritedSpringRoute[] {
  const resolved = types.map((type) => withFoldedPrefixes(type, foldPath));
  const interfaceRoutes = indexInterfaceRoutes(resolved, foldPath);
  return resolved
    .filter((type) => type.kind === 'class' && type.isController && !noReadablePrefix(type))
    .flatMap((type) => inheritedControllerRoutes(type, interfaceRoutes));
}
