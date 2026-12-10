import type Parser from 'tree-sitter';
import { normalizeExtractedRoutePath } from '../../route-extractors/route-path.js';
import {
  isClassLevelMappingAnnotation,
  springAnnotationHttpMethods,
  unquoteSpringLiteral,
} from '../../route-extractors/spring-shared.js';
import {
  annotationWrittenName,
  collectTypeNames,
  headerHasError,
  headerSupertypes,
  javaIdentifier,
  memberKeyName,
  namedTypes,
  type AnnotationBinder,
} from './spring-annotation-scope.js';

export const CONTROLLER_ANNOTATIONS: ReadonlySet<string> = new Set([
  'RestController',
  'Controller',
]);

const NON_MAPPING_TYPES = new Set([...CONTROLLER_ANNOTATIONS, 'FeignClient']);

const anonymousBodies = new Set(['object_creation_expression', 'enum_constant']);

/** An anonymous class body owns its methods even though it has no named declaration. */
export function springMethodOwner(method: Parser.SyntaxNode): Parser.SyntaxNode | null {
  for (let node = method.parent; node; node = node.parent) {
    if (namedTypes.has(node.type)) return node;
    if (anonymousBodies.has(node.type)) return null;
  }
  return null;
}

/**
 * Whether the routes of a method whose owner is not a class or an interface are read. A record is a
 * class (JLS 8.10) and a handler type of its own, so its own type-level prefix applies as a class's
 * does; a record without a prefix of its own is read only when no enclosing type carries one, since
 * it is not known to be served under that prefix. An enum serves nothing: Spring takes a handler
 * from a bean whose type carries `@Controller` or `@RequestMapping`, and component scanning cannot
 * make a bean of an enum (its constructor cannot be called reflectively), so an enum is a handler
 * only when a factory method returns one of its constants, a registration the extractor does not
 * read. This follows Spring's documented rules; no Spring runtime ran here.
 */
export function nonClassOwnerServes(
  owner: Parser.SyntaxNode,
  hasOwnPrefix: boolean,
  enclosingHasPrefix: boolean,
): boolean {
  if (owner.type !== 'record_declaration') return false;
  return hasOwnPrefix || !enclosingHasPrefix;
}

export function declarationAnnotations(node: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const modifiers = node.namedChildren.find((child) => child.type === 'modifiers');
  return (
    modifiers?.namedChildren.filter(
      (child) => child.type === 'annotation' || child.type === 'marker_annotation',
    ) ?? []
  );
}

export function implementedInterfaceNames(typeNode: Parser.SyntaxNode): string[] {
  if (headerHasError(typeNode)) {
    return headerSupertypes(typeNode).implemented.map((path) => path.at(-1) ?? '');
  }
  const interfacesNode = typeNode.childForFieldName('interfaces');
  if (!interfacesNode) return [];
  const out: string[] = [];
  collectTypeNames(interfacesNode, out);
  return out;
}

/** Direct `method_declaration` children of a type (not methods of nested or anonymous types). */
export function directMethods(typeNode: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = [];
  const visit = (node: Parser.SyntaxNode): void => {
    for (const child of node.namedChildren) {
      if (child.type === 'method_declaration') {
        out.push(child);
        continue;
      }
      // Don't descend into a nested or anonymous type — its methods aren't this type's.
      if (child !== typeNode && (namedTypes.has(child.type) || anonymousBodies.has(child.type))) {
        continue;
      }
      visit(child);
    }
  };
  visit(typeNode);
  return out;
}

/**
 * A named annotation argument contributes a route only when its member key is `path` or `value`; a
 * positional argument (no key node) always qualifies. Drops Spring's non-route string attributes
 * (`produces`, `consumes`, `headers`, `name`, `params`) that would otherwise be mis-read as routes.
 */
export function isRouteMemberKey(keyNode: Parser.SyntaxNode | undefined): boolean {
  if (!keyNode) return true;
  const key = memberKeyName(keyNode);
  return key === 'path' || key === 'value';
}

export function annotationName(node: Parser.SyntaxNode): string {
  return annotationWrittenName(node).split('.').pop() ?? '';
}

interface PrefixArms {
  paths: string[];
  complete: boolean;
  fromArray: boolean;
}

const unread: PrefixArms = { paths: [], complete: false, fromArray: false };

function literalPrefix(node: Parser.SyntaxNode): string | null {
  if (node.type !== 'string_literal') return null;
  const path = unquoteSpringLiteral(node.text);
  // A property placeholder or SpEL expression needs the application's value resolver.
  if (path === null || path.includes('${') || path.includes('#{') || path.includes('\\'))
    return null;
  return path;
}

function readPrefixArms(value: Parser.SyntaxNode): PrefixArms | undefined {
  const fromArray = value.type === 'element_value_array_initializer';
  const elements = fromArray ? value.namedChildren.filter((child) => !child.isExtra) : [value];
  if (!elements.length) return undefined;
  const paths = elements.map(literalPrefix).filter((path): path is string => path !== null);
  return { paths, complete: paths.length === elements.length, fromArray };
}

function readMemberPrefixes(annotation: Parser.SyntaxNode, feign: boolean): PrefixArms | undefined {
  const args = annotation.childForFieldName('arguments');
  let result: PrefixArms | undefined;
  let onlyArrays = true;
  for (const child of args?.namedChildren ?? []) {
    if (child.isExtra) continue;
    const key = child.childForFieldName('key') ?? undefined;
    if (feign ? !key || memberKeyName(key) !== 'path' : !isRouteMemberKey(key)) continue;
    const arms = readPrefixArms(child.childForFieldName('value') ?? child);
    if (!arms) continue;
    if (result && !sameAliasValue(result, arms)) return unread;
    onlyArrays &&= arms.fromArray;
    result = arms;
  }
  return result && { ...result, fromArray: onlyArrays, paths: [...new Set(result.paths)] };
}

function sameAliasValue(left: PrefixArms, right: PrefixArms): boolean {
  return (
    left.complete &&
    right.complete &&
    left.paths.length === right.paths.length &&
    left.paths.every((path, i) => path === right.paths[i])
  );
}

/** Whether `annotation` is the annotation `name`, and not another type that the file declares. */
const isNamed = (annotation: Parser.SyntaxNode, name: string, bind: AnnotationBinder): boolean =>
  annotationName(annotation) === name && bind(annotation) !== 'foreign';

/** Whether `annotation` is Spring's class-level `@RequestMapping`, or a registered alias of it. */
const isTypeMapping = (annotation: Parser.SyntaxNode, bind: AnnotationBinder): boolean =>
  isClassLevelMappingAnnotation(annotationName(annotation)) && bind(annotation) !== 'foreign';

/** Static class/interface-level RequestMapping method constraint, or wildcard by default. */
export function typeRequestMethods(
  typeNode: Parser.SyntaxNode,
  bind: AnnotationBinder,
): readonly string[] {
  const mappings = declarationAnnotations(typeNode).filter((ann) => isTypeMapping(ann, bind));
  if (mappings.length === 0) return ['*'];
  if (mappings.length !== 1) return [];
  const mappingName = annotationName(mappings[0]);
  if (!mappingName) return [];
  return springAnnotationHttpMethods(mappingName, javaIdentifier(mappings[0].text));
}

/** The HTTP verbs of a method-level mapping annotation: none when its name binds to another type. */
export function mappingHttpMethods(
  annotation: Parser.SyntaxNode,
  bind: AnnotationBinder,
): readonly string[] {
  const methods = springAnnotationHttpMethods(
    annotationName(annotation),
    javaIdentifier(annotation.text),
  );
  // Ask the binder only about a name the extractors recognise.
  return methods.length > 0 && bind(annotation) === 'foreign' ? [] : methods;
}

/** Whether a declaration carries one of the Spring annotations `names`, as written there. */
export function hasSpringAnnotation(
  declaration: Parser.SyntaxNode,
  names: ReadonlySet<string>,
  bind: AnnotationBinder,
): boolean {
  return declarationAnnotations(declaration).some(
    (ann) => names.has(annotationName(ann)) && bind(ann) !== 'foreign',
  );
}

function readTypeMapping(owner: Parser.SyntaxNode, bind: AnnotationBinder) {
  const annotations = declarationAnnotations(owner);
  const mvc = annotations.find((ann) => isTypeMapping(ann, bind));
  const client = annotations.find((ann) => isNamed(ann, 'FeignClient', bind));
  const prefix = mvc && readMemberPrefixes(mvc, false);
  const clientPrefix = client && readMemberPrefixes(client, true);
  const indirect =
    owner.childForFieldName('superclass') ||
    owner.childForFieldName('interfaces') ||
    owner.namedChildren.some((node) => node.type === 'extends_interfaces');
  // An annotation that is not Spring's `@RestController`, `@Controller` or `@FeignClient` may be a
  // composed mapping, whatever it is called: a type of the file that shares one of those names
  // is not known to be free of one.
  const mayBeComposed = annotations.some(
    (ann) =>
      ann.id !== mvc?.id &&
      !(NON_MAPPING_TYPES.has(annotationName(ann)) && bind(ann) !== 'foreign'),
  );
  return {
    prefix,
    clientPrefix,
    isFeign: client !== undefined,
    rejectedClient: !!client && !!mvc,
    // Spring chooses a direct RequestMapping ahead of meta-annotations on the same type.
    permitsEmptyFold:
      (mvc !== undefined && bind(mvc) === 'spring') || (!mayBeComposed && (!!mvc || !indirect)),
  };
}

export type SpringTypeMapping = ReturnType<typeof readTypeMapping>;

/** Syntax node IDs and their inferred prefixes are local to one parsed tree. */
export function springTypeMappings(bind: AnnotationBinder) {
  const mappings = new Map<number, SpringTypeMapping>();
  return (owner: Parser.SyntaxNode): SpringTypeMapping => {
    let mapping = mappings.get(owner.id);
    if (!mapping) {
      mapping = readTypeMapping(owner, bind);
      mappings.set(owner.id, mapping);
    }
    return mapping;
  };
}

/**
 * The class prefixes a method route is published under, one per distinct readable arm, as Spring
 * registers a handler under every path of a class-level mapping. A Route node is keyed by method
 * and URL, so several prefixes for one handler are several nodes, as for a method path array.
 * Spellings of one arm (`"/a"`, `"a/"`) are one prefix, and a root arm (`""`, `"/"`) publishes the
 * method-relative route. An arm the file cannot read (a constant, a placeholder) is left out, never
 * guessed; with no readable arm the type publishes nothing, since the route would lose its prefix.
 */
export function ingestionPrefixes(prefix: PrefixArms | undefined): string[] | null {
  if (!prefix) return [''];
  const arms = new Map<string, string>();
  for (const path of prefix.paths) {
    const identity = normalizeExtractedRoutePath('', path);
    if (!arms.has(identity)) arms.set(identity, identity === '/' ? '' : path);
  }
  return arms.size ? [...arms.values()] : null;
}
