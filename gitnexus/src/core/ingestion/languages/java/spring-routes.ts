/**
 * Spring route annotation extractor for the ingestion pipeline.
 *
 * Extracts `@GetMapping`, `@PostMapping`, `@PutMapping`, `@DeleteMapping`,
 * `@PatchMapping`, and `@RequestMapping` annotations from Java source files
 * and returns `ExtractedDecoratorRoute[]` with class-level `@RequestMapping`
 * prefixes already resolved per-class.
 *
 * This module is the ingestion-layer counterpart of
 * `group/extractors/http-patterns/java.ts` (which extracts HTTP contracts
 * for cross-repo matching). A tree-sitter query collects method paths.
 * Each method gets its type-level prefix from its owning declaration.
 *
 * The query is predicate-free to avoid the tree-sitter 0.21.x hazard where
 * `#match?` / `#eq?` predicates in a top-level `[...]` alternation silently
 * drop sibling-branch matches (see group-layer `JAVA_ROUTE_ANNOTATION_PATTERNS`
 * header comment for details).
 */

import Parser from 'tree-sitter';
import Java from 'tree-sitter-java';
import type { ExtractedDecoratorRoute } from '../../workers/parse-worker.js';
import {
  intersectSpringHttpMethods,
  springAnnotationHttpMethods,
  isRouteMemberKey,
  findEnclosingType,
  isClassLevelMappingAnnotation,
  unquoteSpringLiteral,
  type SharedSpringType,
} from '../../route-extractors/spring-shared.js';
import { parseJavaConstOperands } from '../../route-extractors/java-const-resolver.js';
import { normalizeExtractedRoutePath } from '../../route-extractors/route-path.js';

import {
  annotationName,
  declarationAnnotations,
  directMethods,
  implementedInterfaceNames,
  ingestionPrefix,
  springMethodOwner,
  springTypeMappings,
} from './spring-route-prefix.js';

// One capture per method path. Read type-level prefix arrays once per owning declaration.
const ROUTE_ANNOTATION_QUERY = `
  [
    (method_declaration
      (modifiers
        (annotation
          name: [(identifier) (scoped_identifier)] @ann
          arguments: (annotation_argument_list
            [(string_literal) @value
             (element_value_array_initializer (string_literal) @value)])))) @node
    (method_declaration
      (modifiers
        (annotation
          name: [(identifier) (scoped_identifier)] @ann
          arguments: (annotation_argument_list
            (element_value_pair
              key: (identifier) @key
              value: [(string_literal) @value
                      (element_value_array_initializer (string_literal) @value)]))))) @node
    (method_declaration
      (modifiers
        (annotation
          name: [(identifier) (scoped_identifier)] @ann
          arguments: (annotation_argument_list
            [(identifier) @value_expr
             (field_access) @value_expr
             (binary_expression) @value_expr
             (element_value_array_initializer
               [(identifier) (field_access) (binary_expression)] @value_expr)])))) @node
    (method_declaration
      (modifiers
        (annotation
          name: [(identifier) (scoped_identifier)] @ann
          arguments: (annotation_argument_list
            (element_value_pair
              key: (identifier) @key
              value: [(identifier) @value_expr
                      (field_access) @value_expr
                      (binary_expression) @value_expr
                      (element_value_array_initializer
                        [(identifier) (field_access) (binary_expression)] @value_expr)]))))) @node
  ]
`;

// The provider registry imports this module in every parser worker, including
// workers that only see other languages. Compile on the first Java extraction.
let routeAnnotationQuery: Parser.Query | undefined;

type MethodContext = {
  prefix: string;
  methods: readonly string[];
  permitsEmptyFold: boolean;
  prefixedByArray: boolean;
};

function springMethodContexts(root: Parser.SyntaxNode) {
  const mappings = springTypeMappings(root);
  const contexts = new Map<number, MethodContext | null>();
  function contextFor(owner: Parser.SyntaxNode): MethodContext | null {
    if (owner.type === 'interface_declaration') return null;
    const mapping = mappings(owner);
    if (owner.type !== 'class_declaration') {
      const enclosing = findEnclosingType(owner);
      if (mapping.prefix || (enclosing && mappings(enclosing.node).prefix)) return null;
    }
    const prefix = ingestionPrefix(mapping.prefix);
    if (prefix === null) return null;
    // A folded empty path can only create a new graph edge if its persisted
    // spelling is one of the patterns the type actually declares.
    const identity = normalizeExtractedRoutePath('', prefix);
    const represented = mapping.prefix?.paths.some(
      (path) => (path.startsWith('/') ? path : `/${path}`) === identity,
    );
    return {
      prefix,
      prefixedByArray: !!prefix && mapping.prefix?.fromArray === true,
      methods: typeRequestMethods(owner),
      permitsEmptyFold: mapping.permitsEmptyFold && represented !== false,
    };
  }
  return (method: Parser.SyntaxNode): MethodContext | null => {
    const owner = springMethodOwner(method);
    if (!owner) return null;
    if (!contexts.has(owner.id)) contexts.set(owner.id, contextFor(owner));
    return contexts.get(owner.id) ?? null;
  };
}

function methodPath(captures: Record<string, Parser.SyntaxNode>, context: MethodContext) {
  if (captures.value) {
    const path = unquoteSpringLiteral(captures.value.text);
    return path === null ? null : { routePath: path };
  }
  const expression = captures.value_expr;
  const operands = parseJavaConstOperands(expression);
  if (!operands) return null;
  return {
    routePath: '',
    routePathExpr: expression.text,
    routePathOperands: operands,
    ...(!context.permitsEmptyFold && { emptyPathTarget: 'unresolved' as const }),
  };
}

function methodRoutes(
  method: Parser.SyntaxNode,
  annotation: Parser.SyntaxNode,
  context: MethodContext,
  filePath: string,
  lineOffset: number,
  path: Pick<
    ExtractedDecoratorRoute,
    'routePath' | 'routePathExpr' | 'routePathOperands' | 'emptyPathTarget'
  >,
  annotationMethods: Map<number, readonly string[]>,
): ExtractedDecoratorRoute[] {
  const name = annotationName(annotation);
  let methods = annotationMethods.get(annotation.id);
  if (!methods) {
    methods = springAnnotationHttpMethods(name, annotation.text);
    annotationMethods.set(annotation.id, methods);
  }
  const handlerName = method.childForFieldName('name')?.text;
  return intersectSpringHttpMethods(context.methods, methods).map((httpMethod) => ({
    ...path,
    filePath,
    httpMethod,
    decoratorName: name,
    lineNumber: annotation.startPosition.row + lineOffset,
    ...(context.prefix && { prefix: context.prefix }),
    ...(handlerName && { handlerName }),
  }));
}

function rememberRelativeRoot(
  methods: Set<string>,
  context: MethodContext,
  value: Parser.SyntaxNode | undefined,
  path: string,
  routes: ExtractedDecoratorRoute[],
): void {
  if (
    !context.prefixedByArray ||
    path !== '' ||
    !value ||
    value.parent?.type === 'element_value_array_initializer'
  )
    return;
  for (const route of routes) methods.add(route.httpMethod);
}

// Scalar method paths under a type-level array historically contributed their
// relative URL to the file index. An unrelated opaque handler cannot claim that
// URL by name. Preserve the existing file lookup only if its verb already occurred.
function useExistingFileRoot(routes: ExtractedDecoratorRoute[], rootMethods: Set<string>): void {
  if (rootMethods.size === 0) return;
  for (const route of routes) {
    if (
      route.emptyPathTarget === 'unresolved' &&
      !route.prefix &&
      rootMethods.has(route.httpMethod)
    ) {
      route.emptyPathTarget = 'file';
    }
  }
}

export function extractSpringRoutes(
  tree: Parser.Tree,
  filePath: string,
  lineOffset = 0,
): ExtractedDecoratorRoute[] {
  routeAnnotationQuery ??= new Parser.Query(Java, ROUTE_ANNOTATION_QUERY);
  const contextFor = springMethodContexts(tree.rootNode);
  const annotationMethods = new Map<number, readonly string[]>();
  const routes: ExtractedDecoratorRoute[] = [];
  const relativeFileRoots = new Set<string>();

  for (const match of routeAnnotationQuery.matches(tree.rootNode)) {
    const caps = Object.fromEntries(match.captures.map(({ name, node }) => [name, node]));
    const annotation = caps.ann.parent;
    if (!annotation || !isRouteMemberKey(caps.key)) continue;
    const context = contextFor(caps.node);
    if (!context) continue;
    const path = methodPath(caps, context);
    if (!path) continue;
    const matched = methodRoutes(
      caps.node,
      annotation,
      context,
      filePath,
      lineOffset,
      path,
      annotationMethods,
    );
    routes.push(...matched);
    rememberRelativeRoot(relativeFileRoots, context, caps.value, path.routePath, matched);
  }

  const methodWithoutPath = (method: Parser.SyntaxNode) => {
    const context = contextFor(method);
    if (!context) return;
    for (const annotation of declarationAnnotations(method)) {
      if (annotationHasRouteMember(annotation)) continue;
      routes.push(
        ...methodRoutes(
          method,
          annotation,
          context,
          filePath,
          lineOffset,
          { routePath: '' },
          annotationMethods,
        ),
      );
    }
  };
  for (const match of getTypeDeclarationQuery().matches(tree.rootNode)) {
    const owner = match.captures[0].node;
    if (owner.type === 'class_declaration') directMethods(owner).forEach(methodWithoutPath);
  }
  useExistingFileRoot(routes, relativeFileRoots);
  return routes;
}

/**
 * Tree-sitter query capturing every Java type declaration (class + interface),
 * used by `extractSpringTypes` to build the project-wide `SharedSpringType`
 * view the cross-file interface-inheritance pass consumes (#2288).
 */
const TYPE_DECLARATION_QUERY = `[(class_declaration) @type (interface_declaration) @type]`;
let typeDeclarationQuery: Parser.Query | undefined;

function getTypeDeclarationQuery(): Parser.Query {
  typeDeclarationQuery ??= new Parser.Query(Java, TYPE_DECLARATION_QUERY);
  return typeDeclarationQuery;
}

/**
 * Collect the route path(s) carried by an annotation's argument list, honoring
 * both positional and `path =`/`value =` named arguments and both the bare
 * string and array forms. Non-route named args (`consumes`, `produces`, …) are
 * dropped via `isRouteMemberKey`. Returns one entry per string element.
 */
function annotationRoutePaths(ann: Parser.SyntaxNode): string[] {
  const args = ann.childForFieldName('arguments');
  if (!args) return [];
  const out: string[] = [];
  const pushLiteral = (lit: Parser.SyntaxNode): void => {
    const v = unquoteSpringLiteral(lit.text);
    if (v !== null) out.push(v);
  };
  const pushFromValue = (valueNode: Parser.SyntaxNode): void => {
    if (valueNode.type === 'string_literal') pushLiteral(valueNode);
    else if (valueNode.type === 'element_value_array_initializer') {
      for (const el of valueNode.namedChildren) if (el.type === 'string_literal') pushLiteral(el);
    }
  };
  for (const child of args.namedChildren) {
    if (child.type === 'string_literal' || child.type === 'element_value_array_initializer') {
      pushFromValue(child); // positional
    } else if (child.type === 'element_value_pair') {
      const key = child.childForFieldName('key');
      if (!isRouteMemberKey(key ?? undefined)) continue;
      const value = child.childForFieldName('value');
      if (value) pushFromValue(value);
    }
  }
  return out;
}

/** Whether an annotation explicitly supplies a positional or path/value member. */
function annotationHasRouteMember(ann: Parser.SyntaxNode): boolean {
  const args = ann.childForFieldName('arguments');
  if (!args) return false;
  for (const child of args.namedChildren) {
    if (child.type !== 'element_value_pair') return true;
    const key = child.childForFieldName('key');
    if (isRouteMemberKey(key ?? undefined)) return true;
  }
  return false;
}

/** Static class/interface-level RequestMapping method constraint, or wildcard by default. */
function typeRequestMethods(typeNode: Parser.SyntaxNode): readonly string[] {
  const mappings = declarationAnnotations(typeNode).filter((ann) =>
    isClassLevelMappingAnnotation(annotationName(ann)),
  );
  if (mappings.length === 0) return ['*'];
  if (mappings.length !== 1) return [];
  const mappingName = annotationName(mappings[0]);
  if (!mappingName) return [];
  return springAnnotationHttpMethods(mappingName, mappings[0].text);
}

function annotationRoutePathsOrDefault(ann: Parser.SyntaxNode): string[] {
  const paths = annotationRoutePaths(ann);
  if (paths.length > 0) return paths;
  return annotationHasRouteMember(ann) ? [] : [''];
}

/** Class-level `@RequestMapping` prefixes for a type (array-aware; may be []). */
function typeClassPrefixes(typeNode: Parser.SyntaxNode): string[] {
  const prefixes: string[] = [];
  for (const ann of declarationAnnotations(typeNode)) {
    if (isClassLevelMappingAnnotation(annotationName(ann)))
      prefixes.push(...annotationRoutePaths(ann));
  }
  return prefixes;
}

/**
 * Build the project-wide `SharedSpringType` view for one Java file: every class
 * and interface with its class prefixes, implemented interfaces, controller
 * flag, and per-method route annotations. The cross-file inheritance pass
 * (#2288) feeds these into the shared `resolveInheritedSpringRoutes` so a
 * concrete controller inherits the `@*Mapping`s declared on its interfaces.
 *
 * This is the ingestion counterpart of the group layer's `collectSpringTypes`
 * (`group/extractors/http-patterns/java.ts`); both produce the same neutral
 * shape so the two layers resolve inheritance identically (#2078 parity).
 */
export function extractSpringTypes(tree: Parser.Tree, filePath: string): SharedSpringType[] {
  const out: SharedSpringType[] = [];
  for (const match of getTypeDeclarationQuery().matches(tree.rootNode)) {
    const typeNode = match.captures.find((c) => c.name === 'type')?.node;
    if (!typeNode) continue;
    const name = typeNode.childForFieldName('name')?.text;
    if (!name) continue;
    const kind = typeNode.type === 'interface_declaration' ? 'interface' : 'class';

    const annNames = new Set(declarationAnnotations(typeNode).map(annotationName));
    const isController =
      kind === 'class' && (annNames.has('RestController') || annNames.has('Controller'));
    const classMethods = typeRequestMethods(typeNode);

    const methods = directMethods(typeNode)
      .map((methodNode) => {
        const methodName = methodNode.childForFieldName('name')?.text;
        if (!methodName) return null;
        const routes: Array<{ method: string; path: string }> = [];
        for (const ann of declarationAnnotations(methodNode)) {
          const methodMethods = springAnnotationHttpMethods(annotationName(ann), ann.text);
          const verbs = intersectSpringHttpMethods(classMethods, methodMethods);
          for (const verb of verbs) {
            for (const path of annotationRoutePathsOrDefault(ann))
              routes.push({ method: verb, path });
          }
        }
        return { name: methodName, routes };
      })
      .filter(
        (m): m is { name: string; routes: Array<{ method: string; path: string }> } => m !== null,
      );

    out.push({
      filePath,
      kind,
      name,
      classPrefixes: typeClassPrefixes(typeNode),
      implementedInterfaces: kind === 'class' ? implementedInterfaceNames(typeNode) : [],
      isController,
      methods,
    });
  }
  return out;
}
