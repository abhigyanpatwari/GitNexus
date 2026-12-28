/**
 * Spring route annotation extractor for the ingestion pipeline.
 *
 * Extracts `@GetMapping`, `@PostMapping`, `@PutMapping`, `@DeleteMapping`,
 * `@PatchMapping`, and `@RequestMapping` annotations from Java source files
 * and returns `ExtractedDecoratorRoute[]` with class-level `@RequestMapping`
 * prefixes resolved per-class. A prefix written through a constant is folded later.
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
  type SharedSpringType,
  type SpringMethodPath,
} from '../../route-extractors/spring-shared.js';
import {
  javaRouteStringLiteral,
  parseJavaRouteOperands,
} from '../../route-extractors/java-const-resolver.js';

import {
  annotationName,
  CONTROLLER_ANNOTATIONS,
  declarationAnnotations,
  directMethods,
  hasSpringAnnotation,
  implementedInterfaceNames,
  ingestionPrefixes,
  isRouteMemberKey,
  mappingHttpMethods,
  nonClassOwnerServes,
  annotationHasRouteMember,
  springMethodOwner,
  springTypeMappings,
  typeRequestMethods,
} from './spring-route-prefix.js';
import {
  declaredName,
  springAnnotationBinder,
  type AnnotationBinder,
} from './spring-annotation-scope.js';
import { JAVA_IDENTIFIER } from './type-spelling.js';

// A skipped source may still declare a competing type. A comment between the
// keyword and name leaves its name unknown. Confirm both cases on the tree.
const TYPE_HINT = new RegExp(
  String.raw`\b(?:class|enum|record|interface)(?:\s+(${JAVA_IDENTIFIER})|\s*\/)`,
  'gu',
);

export function* possibleJavaTypeNames(source: string): Iterable<string | undefined> {
  for (const match of source.matchAll(TYPE_HINT)) yield match[1];
}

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
  ownerStart: number;
  prefixes: NonNullable<ReturnType<typeof ingestionPrefixes>>;
  methods: readonly string[];
  permitsEmptyFold: boolean;
  prefixedByArray: boolean;
};

/** Classes are eligible. A record needs a controller stereotype. Enums never serve routes. */
function ownerServes(owner: Parser.SyntaxNode, mappings: ReturnType<typeof springTypeMappings>) {
  return owner.type === 'class_declaration' || nonClassOwnerServes(owner, mappings(owner));
}

function springMethodContexts(bind: AnnotationBinder) {
  const mappings = springTypeMappings(bind);
  const contexts = new Map<number, MethodContext | null>();
  function contextFor(owner: Parser.SyntaxNode): MethodContext | null {
    if (owner.type === 'interface_declaration') return null;
    const mapping = mappings(owner);
    if (!ownerServes(owner, mappings)) return null;
    const prefixes = ingestionPrefixes(mapping.prefix);
    if (prefixes === null) return null;
    // A constant arm can still fold to the root or to nothing, so it establishes no file root.
    const literals = prefixes.filter((arm) => !arm.prefixOperands);
    return {
      ownerStart: owner.startIndex,
      prefixes,
      prefixedByArray:
        mapping.prefix?.fromArray === true &&
        literals.length > 0 &&
        literals.every((arm) => arm.prefix),
      methods: typeRequestMethods(owner, bind),
      permitsEmptyFold: mapping.permitsEmptyFold,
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
    const path = javaRouteStringLiteral(captures.value);
    return path === null ? null : { routePath: path };
  }
  const expression = captures.value_expr;
  const operands = parseJavaRouteOperands(expression);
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
  httpMethodsOf: (annotation: Parser.SyntaxNode) => readonly string[],
): ExtractedDecoratorRoute[] {
  const name = annotationName(annotation);
  const methods = httpMethodsOf(annotation);
  const handlerName = method.childForFieldName('name')?.text;
  const verbs = intersectSpringHttpMethods(context.methods, methods);
  return context.prefixes.flatMap((prefix) =>
    verbs.map((httpMethod) => ({
      ...path,
      filePath,
      httpMethod,
      decoratorName: name,
      lineNumber: annotation.startPosition.row + lineOffset,
      ownerStart: context.ownerStart,
      methodStart: method.startIndex,
      ...prefix,
      ...(handlerName && { handlerName }),
    })),
  );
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
    (value.parent?.type === 'element_value_array_initializer' &&
      value.parent.namedChildren.filter((item) => !item.isExtra).length !== 1)
  )
    return;
  for (const route of routes) methods.add(route.httpMethod);
}

// Singleton method paths under a type-level array can contribute their
// relative URL to the file index. An unrelated opaque handler cannot claim that
// URL by name. Preserve the existing file lookup only if its verb already occurred.
function useExistingFileRoot(routes: ExtractedDecoratorRoute[], rootMethods: Set<string>): void {
  if (rootMethods.size === 0) return;
  for (const route of routes) {
    if (
      route.emptyPathTarget === 'unresolved' &&
      !route.prefix &&
      !route.prefixOperands &&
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
  bind = springAnnotationBinder(tree.rootNode),
): ExtractedDecoratorRoute[] {
  routeAnnotationQuery ??= new Parser.Query(Java, ROUTE_ANNOTATION_QUERY);
  const contextFor = springMethodContexts(bind);
  const annotationMethods = new Map<number, readonly string[]>();
  const httpMethodsOf = (annotation: Parser.SyntaxNode): readonly string[] => {
    let methods = annotationMethods.get(annotation.id);
    if (!methods) {
      methods = mappingHttpMethods(annotation, bind);
      annotationMethods.set(annotation.id, methods);
    }
    return methods;
  };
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
      httpMethodsOf,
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
          httpMethodsOf,
        ),
      );
    }
  };
  // The owner of a method is found as for a method with a written path, so a class and a record
  // are read alike (an enum serves nothing); `contextFor` leaves an interface to the type collector.
  for (const method of tree.rootNode.descendantsOfType('method_declaration')) {
    methodWithoutPath(method);
  }
  useExistingFileRoot(routes, relativeFileRoots);
  return routes;
}

/**
 * Tree-sitter query capturing every Java type declaration (class + interface),
 * used by `extractSpringTypes` to build the project-wide `SharedSpringType`
 * view the cross-file interface-inheritance pass consumes (#2288).
 */
const TYPE_DECLARATION_QUERY = `[(class_declaration) @type (interface_declaration) @type (record_declaration) @type]`;
let typeDeclarationQuery: Parser.Query | undefined;

function getTypeDeclarationQuery(): Parser.Query {
  typeDeclarationQuery ??= new Parser.Query(Java, TYPE_DECLARATION_QUERY);
  return typeDeclarationQuery;
}

function annotationPathArm(arm: Parser.SyntaxNode): SpringMethodPath | undefined {
  if (arm.type === 'string_literal') {
    const path = javaRouteStringLiteral(arm);
    return path === null ? undefined : { path };
  }
  const pathOperands = parseJavaRouteOperands(arm);
  return pathOperands ? { pathOperands } : undefined;
}

function routeArgumentValues(arg: Parser.SyntaxNode): readonly Parser.SyntaxNode[] {
  const named = arg.type === 'element_value_pair';
  if (named && !isRouteMemberKey(arg.childForFieldName('key') ?? undefined)) return [];
  const value = named ? arg.childForFieldName('value') : arg;
  if (!value) return [];
  return value.type === 'element_value_array_initializer' ? value.namedChildren : [value];
}

/**
 * Collect the route path(s) carried by an annotation's argument list, honoring
 * both positional and `path =`/`value =` named arguments and both the bare
 * string and array forms. Non-route named args (`consumes`, `produces`, …) are
 * dropped via `isRouteMemberKey`. Constant operands retain the interface's declaring file for the project-wide fold.
 */
function annotationRoutePaths(ann: Parser.SyntaxNode): SpringMethodPath[] {
  const args = ann.childForFieldName('arguments')?.namedChildren ?? [];
  const paths = args
    .flatMap(routeArgumentValues)
    .map(annotationPathArm)
    .filter((path) => path !== undefined);
  return paths.length || annotationHasRouteMember(ann) ? paths : [{ path: '' }];
}

/**
 * Build the project-wide `SharedSpringType` view for one Java file: every class,
 * record and interface with its class prefixes, implemented interfaces, controller
 * flag, and per-method route annotations. The cross-file inheritance pass
 * (#2288) feeds these into the shared `resolveInheritedSpringRoutes` so a
 * concrete controller inherits the `@*Mapping`s declared on its interfaces.
 *
 * This is the ingestion counterpart of the group layer's `collectSpringTypes`
 * (`group/extractors/http-patterns/java.ts`); both produce the same neutral
 * shape so the two layers resolve inheritance identically (#2078 parity).
 */
export function extractSpringTypes(
  tree: Parser.Tree,
  filePath: string,
  bind = springAnnotationBinder(tree.rootNode),
): SharedSpringType[] {
  const out: SharedSpringType[] = [];
  const mappingOf = springTypeMappings(bind);
  for (const match of getTypeDeclarationQuery().matches(tree.rootNode)) {
    const typeNode = match.captures.find((c) => c.name === 'type')?.node;
    if (!typeNode) continue;
    const name = declaredName(typeNode);
    if (!name) continue;
    const kind = typeNode.type === 'interface_declaration' ? 'interface' : 'class';

    // A record is a class that may implement interfaces; the shared resolver reads it as one.
    const isController =
      kind === 'class' &&
      hasSpringAnnotation(typeNode, CONTROLLER_ANNOTATIONS, bind) &&
      ownerServes(typeNode, mappingOf);
    const classMethods = typeRequestMethods(typeNode, bind);
    const { prefix, emptyFoldPrefix } = mappingOf(typeNode);

    const methods = directMethods(typeNode)
      .map((methodNode) => {
        const methodName = methodNode.childForFieldName('name')?.text;
        if (!methodName) return null;
        const routes: SharedSpringType['methods'][number]['routes'] = [];
        for (const ann of declarationAnnotations(methodNode)) {
          const methodMethods = mappingHttpMethods(ann, bind);
          const verbs = intersectSpringHttpMethods(classMethods, methodMethods);
          for (const verb of verbs) {
            for (const path of annotationRoutePaths(ann)) routes.push({ method: verb, ...path });
          }
        }
        return { name: methodName, startIndex: methodNode.startIndex, routes };
      })
      .filter((m): m is NonNullable<typeof m> => m !== null);

    out.push({
      filePath,
      startIndex: typeNode.startIndex,
      kind,
      name,
      classPrefixes: prefix?.paths ?? [],
      ...(emptyFoldPrefix && { emptyFoldPrefix }),
      ...(prefix?.constants?.length && { classPrefixOperands: prefix.constants }),
      ...(prefix && !prefix.complete && { prefixUnreadable: true }),
      implementedInterfaces: kind === 'class' ? implementedInterfaceNames(typeNode) : [],
      isController,
      methods,
    });
  }
  return out;
}
