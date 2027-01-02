import type Parser from 'tree-sitter';
import { javaRouteStringLiteral } from '../../route-extractors/java-const-resolver.js';
import { normalizeExtractedRoutePath } from '../../route-extractors/route-path.js';
import {
  isClassLevelMappingAnnotation,
  springAnnotationHttpMethods,
} from '../../route-extractors/spring-shared.js';
import {
  annotationWrittenName,
  collectTypeNames,
  attachedSpringAnnotations,
  detachedSpringAnnotations,
  headerHasError,
  headerSupertypes,
  javaIdentifier,
  localSpringSuperclass,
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

/** Spring MVC discovers a record handler through the stereotype on the record itself. */
export function nonClassOwnerServes(owner: Parser.SyntaxNode, mapping: SpringTypeMapping): boolean {
  return owner.type === 'record_declaration' && mapping.isController;
}

export function declarationAnnotations(node: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const modifiers = node.namedChildren.find((child) => child.type === 'modifiers');
  const repaired = attachedSpringAnnotations(node, modifiers);
  if (repaired) return [...repaired];
  const attached =
    modifiers?.namedChildren.filter(
      (child) => child.type === 'annotation' || child.type === 'marker_annotation',
    ) ?? [];
  const recovered = detachedSpringAnnotations(node);
  return recovered.length ? [...recovered, ...attached] : attached;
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

function isPathArgument(keyNode: Parser.SyntaxNode | undefined): boolean {
  if (!keyNode) return true;
  const key = memberKeyName(keyNode);
  return key === 'path' || key === 'value';
}

// A query matches each element of a method path array. Select a single
// agreeing alias once per argument list, including for the inherited view.
const methodPathKeys = new WeakMap<Parser.SyntaxNode, number | null>();

export function isRouteMemberKey(keyNode: Parser.SyntaxNode | undefined): boolean {
  if (!keyNode) return true;
  if (!isPathArgument(keyNode)) return false;
  const args = keyNode.parent?.parent;
  if (!args || args.namedChildCount < 2) return true;
  let selected = methodPathKeys.get(args);
  if (selected === undefined) {
    selected = readMappingMembers(args, false)?.keyId ?? null;
    methodPathKeys.set(args, selected);
  }
  return selected === keyNode.id;
}

export function annotationName(node: Parser.SyntaxNode): string {
  return annotationWrittenName(node).split('.').pop() ?? '';
}

interface PrefixArms {
  paths: string[];
  complete: boolean;
  fromArray: boolean;
  expressions?: string[];
}

const unread: PrefixArms = { paths: [], complete: false, fromArray: false };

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

function literalPrefix(node: Parser.SyntaxNode): string | null {
  return readablePrefix(javaRouteStringLiteral(node));
}

function readablePrefix(path: string | null): string | null {
  // A property placeholder or SpEL expression needs the application's value resolver.
  if (path === null || path.includes('${') || path.includes('#{') || unsupportedPathEscape(path))
    return null;
  return path;
}

function readPrefixArms(value: Parser.SyntaxNode): PrefixArms | undefined {
  const fromArray = value.type === 'element_value_array_initializer';
  const elements = fromArray ? value.namedChildren.filter((child) => !child.isExtra) : [value];
  if (!elements.length) return undefined;
  const paths = elements.map(literalPrefix).filter((path): path is string => path !== null);
  const complete = paths.length === elements.length;
  return {
    paths,
    complete,
    fromArray,
    ...(!complete && { expressions: elements.map((element) => element.text) }),
  };
}

function readMemberPrefixes(annotation: Parser.SyntaxNode, feign: boolean): PrefixArms | undefined {
  const args = annotation.childForFieldName('arguments');
  return args ? readMappingMembers(args, feign)?.prefix : undefined;
}

function readMappingMembers(args: Parser.SyntaxNode, feign: boolean) {
  let result: PrefixArms | undefined;
  let keyId: number | undefined;
  let onlyArrays = true;
  for (const child of args.namedChildren) {
    if (child.isExtra) continue;
    const key = child.childForFieldName('key') ?? undefined;
    if (feign ? !key || memberKeyName(key) !== 'path' : !isPathArgument(key)) continue;
    const arms = readPrefixArms(child.childForFieldName('value') ?? child);
    if (!arms) continue;
    if (result && !sameAliasValue(result, arms)) return { prefix: unread, keyId: null };
    keyId ??= key?.id;
    onlyArrays &&= arms.fromArray;
    result = arms;
  }
  if (!result) return undefined;
  return {
    keyId,
    prefix: { ...result, fromArray: onlyArrays, paths: [...new Set(result.paths)] },
  };
}

function sameAliasValue(left: PrefixArms, right: PrefixArms): boolean {
  const a = left.expressions ?? left.paths;
  const b = right.expressions ?? right.paths;
  return (
    left.complete === right.complete && a.length === b.length && a.every((arm, i) => arm === b[i])
  );
}

/** The explicit empty array is the Spring default. A supplied, unreadable expression
 * still claims the member and prevents a fabricated route to the class root. */
export function annotationHasRouteMember(annotation: Parser.SyntaxNode): boolean {
  const args = annotation.childForFieldName('arguments');
  return (
    args?.namedChildren.some((child) => {
      if (child.isExtra) return false;
      const key = child.childForFieldName('key') ?? undefined;
      // Conflicting aliases still claim the path. Suppress the root fallback.
      if (!isPathArgument(key)) return false;
      const value = child.childForFieldName('value') ?? child;
      return (
        value.type !== 'element_value_array_initializer' ||
        value.hasError ||
        value.namedChildren.some((item) => !item.isExtra)
      );
    }) ?? false
  );
}

/** Whether `annotation` is the annotation `name`, and not another type that the file declares. */
const isNamed = (annotation: Parser.SyntaxNode, name: string, bind: AnnotationBinder): boolean =>
  annotationName(annotation) === name && bind(annotation) !== 'foreign';

/** Whether `annotation` is Spring's class-level `@RequestMapping`, or a registered alias of it. */
const isTypeMapping = (annotation: Parser.SyntaxNode, bind: AnnotationBinder): boolean =>
  isClassLevelMappingAnnotation(annotationName(annotation)) && bind(annotation) !== 'foreign';

/** Select the same declaration for both prefix and HTTP method. A pathless
 * mapping still overrides the parent. Interfaces have their own project pass. */
function typeMappings(
  owner: Parser.SyntaxNode,
  annotations: Parser.SyntaxNode[],
  bind: AnnotationBinder,
) {
  const read = (items: Parser.SyntaxNode[]) => {
    const mappings = items.filter((ann) => isTypeMapping(ann, bind));
    const candidates = mappings.length ? [] : items.map((ann) => bind.mappingPaths?.(ann));
    return { mappings, candidates, composed: composedPrefix(candidates) };
  };
  const own = read(annotations);
  if (
    own.mappings.length ||
    own.composed ||
    annotations.some((ann) => isNamed(ann, 'FeignClient', bind))
  )
    return own;
  const seen = new Set([owner.id]);
  let parent = localSpringSuperclass(owner);
  while (parent && !seen.has(parent.id)) {
    seen.add(parent.id);
    const inherited = read(declarationAnnotations(parent));
    if (inherited.mappings.length || inherited.composed) {
      // Only the owner's candidates correspond to its annotation positions.
      return { ...inherited, candidates: own.candidates };
    }
    parent = localSpringSuperclass(parent);
  }
  return own;
}

/** Static class/interface-level RequestMapping method constraint, or wildcard by default. */
export function typeRequestMethods(
  typeNode: Parser.SyntaxNode,
  bind: AnnotationBinder,
): readonly string[] {
  const { mappings } = typeMappings(typeNode, declarationAnnotations(typeNode), bind);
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

function composedPrefix(
  candidates: readonly (readonly string[] | null | undefined)[],
): PrefixArms | undefined {
  let result: PrefixArms | undefined;
  for (const paths of candidates) {
    if (paths === undefined || paths?.length === 0) continue;
    if (result || paths === null || paths.some((path) => readablePrefix(path) === null))
      return unread;
    result = { paths: [...paths], complete: true, fromArray: paths.length > 1 };
  }
  return result;
}

function readTypeMapping(owner: Parser.SyntaxNode, bind: AnnotationBinder) {
  const annotations = declarationAnnotations(owner);
  const {
    mappings: [mvc],
    candidates,
    composed,
  } = typeMappings(owner, annotations, bind);
  const client = annotations.find((ann) => isNamed(ann, 'FeignClient', bind));
  const prefix = mvc ? readMemberPrefixes(mvc, false) : composed;
  const clientPrefix = client && readMemberPrefixes(client, true);
  const inheritsPrefix =
    owner.childForFieldName('superclass') ||
    owner.namedChildren.some((node) => node.type === 'extends_interfaces');
  const indirect = inheritsPrefix || owner.childForFieldName('interfaces');
  const isController = annotations.some(
    (ann) => CONTROLLER_ANNOTATIONS.has(annotationName(ann)) && bind(ann) !== 'foreign',
  );
  // A local marker can be ruled out as a composed prefix on an identified controller.
  // A foreign controller stereotype cannot establish a handler for a vendor mapping.
  const mayBeComposed = annotations.some(
    (ann, index) =>
      ann.id !== mvc?.id &&
      candidates[index]?.length !== 0 &&
      !(NON_MAPPING_TYPES.has(annotationName(ann)) && bind(ann) !== 'foreign') &&
      !(isController && bind.isNonMapping?.(ann)),
  );
  const springMapping = !!mvc && bind(mvc) === 'spring';
  const direct = mvc ? annotations.includes(mvc) && springMapping : prefix?.complete === true;
  // The project pass knows the interface that supplied the route. A plain
  // implementing controller can therefore use that interface's prefix.
  let emptyFoldPrefix: 'resolved' | 'unresolved' | undefined;
  // A known superclass prefix, including an explicitly pathless one, wins over the interface.
  if (direct || (springMapping && prefix?.complete !== false)) emptyFoldPrefix = 'resolved';
  else if (mayBeComposed || (!mvc && inheritsPrefix)) emptyFoldPrefix = 'unresolved';
  return {
    prefix,
    clientPrefix,
    emptyFoldPrefix,
    isController,
    isFeign: client !== undefined,
    rejectedClient: !!client && !!mvc,
    // Spring chooses a direct RequestMapping ahead of meta-annotations on the same type.
    permitsEmptyFold: direct || (!mayBeComposed && (!!mvc || !indirect)),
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
