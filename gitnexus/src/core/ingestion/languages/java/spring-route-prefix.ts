import type Parser from 'tree-sitter';
import { normalizeExtractedRoutePath } from '../../route-extractors/route-path.js';
import {
  isClassLevelMappingAnnotation,
  isRouteMemberKey,
  unquoteSpringLiteral,
} from '../../route-extractors/spring-shared.js';

const NON_MAPPING_TYPES = new Set(['RestController', 'Controller', 'FeignClient']);

const namedTypes = new Set([
  'class_declaration',
  'interface_declaration',
  'record_declaration',
  'enum_declaration',
  'annotation_type_declaration',
]);

const anonymousBodies = new Set(['object_creation_expression', 'enum_constant']);

/** An anonymous class body owns its methods even though it has no named declaration. */
export function springMethodOwner(method: Parser.SyntaxNode): Parser.SyntaxNode | null {
  for (let node = method.parent; node; node = node.parent) {
    if (namedTypes.has(node.type)) return node;
    if (anonymousBodies.has(node.type)) return null;
  }
  return null;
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
  const interfacesNode = typeNode.childForFieldName('interfaces');
  if (!interfacesNode) return [];
  const out: string[] = [];
  const visit = (node: Parser.SyntaxNode): void => {
    // `Handler<Api>` implements Handler; the type arguments name no implemented interface.
    if (node.type === 'type_arguments') return;
    if (node.type === 'type_identifier' || node.type === 'scoped_type_identifier') {
      out.push(node.text.slice(node.text.lastIndexOf('.') + 1));
      return;
    }
    for (const child of node.namedChildren) visit(child);
  };
  visit(interfacesNode);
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

export function annotationName(node: Parser.SyntaxNode): string {
  return node.childForFieldName('name')?.text.split('.').pop() ?? '';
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
    if (feign ? key?.text !== 'path' : !isRouteMemberKey(key)) continue;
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

const MVC_ANNOTATIONS = 'org.springframework.web.bind.annotation';
const REQUEST_MAPPING = MVC_ANNOTATIONS + '.RequestMapping';

function importsRequestMapping(root: Parser.SyntaxNode): boolean {
  let wildcard = false;
  for (const node of root.namedChildren) {
    if (node.type !== 'import_declaration') continue;
    const target = node.namedChildren.find((child) => child.type === 'scoped_identifier')?.text;
    if (target?.endsWith('.RequestMapping')) return target === REQUEST_MAPPING;
    if (target === MVC_ANNOTATIONS && node.namedChildren.some((child) => child.type === 'asterisk'))
      wildcard = true;
  }
  return wildcard;
}

const TYPE_BODIES = new Set(['class_body', 'interface_body', 'enum_body', 'annotation_type_body']);

const isRequestMappingType = (node: Parser.SyntaxNode): boolean =>
  node.type === 'annotation_type_declaration' &&
  node.childForFieldName('name')?.text === 'RequestMapping';

/** The member annotation types of a type body, without a private one when `inherited`. */
function declaresRequestMapping(body: Parser.SyntaxNode, inherited: boolean): boolean {
  const members = body.namedChildren.flatMap((child) =>
    child.type === 'enum_body_declarations' ? child.namedChildren : [child],
  );
  return members.some(
    (member) =>
      isRequestMappingType(member) &&
      !(inherited && declarationModifiers(member).some((modifier) => modifier.type === 'private')),
  );
}

function declarationModifiers(node: Parser.SyntaxNode): Parser.SyntaxNode[] {
  return node.namedChildren.find((child) => child.type === 'modifiers')?.children ?? [];
}

const SUPERTYPE_CLAUSES = new Set(['superclass', 'super_interfaces', 'extends_interfaces']);

/** Simple names of the superclass and superinterfaces a type declares. */
function supertypeNames(type: Parser.SyntaxNode): string[] {
  const out: string[] = [];
  const visit = (node: Parser.SyntaxNode): void => {
    if (node.type === 'type_arguments') return;
    if (node.type === 'type_identifier' || node.type === 'scoped_type_identifier') {
      out.push(node.text.slice(node.text.lastIndexOf('.') + 1));
      return;
    }
    for (const child of node.namedChildren) visit(child);
  };
  for (const child of type.namedChildren) {
    if (SUPERTYPE_CLAUSES.has(child.type)) visit(child);
  }
  return out;
}

/**
 * Whether the members of a type, declared or inherited from a supertype declared in this file,
 * include an annotation type named `RequestMapping`. A supertype the file does not declare is not
 * read: its members are unknown here.
 */
function hasRequestMappingMember(
  type: Parser.SyntaxNode,
  typesByName: ReadonlyMap<string, Parser.SyntaxNode[]>,
  seen: Set<number>,
  inherited = false,
): boolean {
  if (seen.has(type.id)) return false;
  seen.add(type.id);
  const body = type.childForFieldName('body');
  if (body && declaresRequestMapping(body, inherited)) return true;
  return supertypeNames(type).some((name) =>
    (typesByName.get(name) ?? []).some((declared) =>
      hasRequestMappingMember(declared, typesByName, seen, true),
    ),
  );
}

/**
 * Whether the simple name `RequestMapping` on the declaration of `owner` binds to a type of the
 * file instead of the imported Spring annotation (JLS 6.4.1). The annotations of a declaration are
 * in the scope that encloses it: the members of its enclosing types, declared or inherited, then
 * the top-level types of the file. Its own members are not in scope there, so an annotation type
 * nested in `owner` or inherited by it does not apply to `owner`'s own mapping.
 */
function shadowsRequestMapping(
  owner: Parser.SyntaxNode,
  typesByName: ReadonlyMap<string, Parser.SyntaxNode[]>,
): boolean {
  for (let node = owner.parent; node; node = node.parent) {
    if (node.type === 'program') return node.namedChildren.some(isRequestMappingType);
    if (TYPE_BODIES.has(node.type) && bodyHasRequestMapping(node, typesByName)) return true;
  }
  return false;
}

/** The enclosing type's members, inherited ones too; an anonymous class has no supertype to read. */
function bodyHasRequestMapping(
  body: Parser.SyntaxNode,
  typesByName: ReadonlyMap<string, Parser.SyntaxNode[]>,
): boolean {
  const type = body.parent;
  return type && namedTypes.has(type.type)
    ? hasRequestMappingMember(type, typesByName, new Set())
    : declaresRequestMapping(body, false);
}

function typeDeclarationsByName(root: Parser.SyntaxNode): Map<string, Parser.SyntaxNode[]> {
  const byName = new Map<string, Parser.SyntaxNode[]>();
  for (const type of root.descendantsOfType([...namedTypes])) {
    const name = type.childForFieldName('name')?.text;
    if (name) byName.set(name, [...(byName.get(name) ?? []), type]);
  }
  return byName;
}

function readTypeMapping(
  owner: Parser.SyntaxNode,
  hasLocalFeign: boolean,
  directNames: ReadonlySet<string>,
) {
  const annotations = declarationAnnotations(owner);
  const mvc = annotations.find((ann) => isClassLevelMappingAnnotation(annotationName(ann)));
  const client = annotations.find((ann) => annotationName(ann) === 'FeignClient');
  const prefix = mvc && readMemberPrefixes(mvc, false);
  const clientPrefix = client && readMemberPrefixes(client, true);
  const indirect =
    owner.childForFieldName('superclass') ||
    owner.childForFieldName('interfaces') ||
    owner.namedChildren.some((node) => node.type === 'extends_interfaces');
  const mayBeComposed = annotations.some(
    (ann) => !NON_MAPPING_TYPES.has(annotationName(ann)) && ann.id !== mvc?.id,
  );
  return {
    prefix,
    clientPrefix,
    isFeign: client !== undefined,
    localFeign: client?.childForFieldName('name')?.text === 'FeignClient' && hasLocalFeign,
    rejectedClient: !!client && !!mvc,
    // Spring chooses a direct RequestMapping ahead of meta-annotations on the same type.
    permitsEmptyFold:
      directNames.has(mvc?.childForFieldName('name')?.text ?? '') ||
      (!mayBeComposed && (!!mvc || !indirect)),
  };
}

export type SpringTypeMapping = ReturnType<typeof readTypeMapping>;

/** Syntax node IDs and their inferred prefixes are local to one parsed tree. */
export function springTypeMappings(root: Parser.SyntaxNode) {
  const importsSpring = importsRequestMapping(root);
  let typesByName: Map<string, Parser.SyntaxNode[]> | undefined;
  // The simple name stands for Spring's annotation only where nothing of the file hides it.
  const directNamesOf = (owner: Parser.SyntaxNode): ReadonlySet<string> => {
    const names = new Set([REQUEST_MAPPING]);
    if (!importsSpring) return names;
    typesByName ??= typeDeclarationsByName(root);
    if (!shadowsRequestMapping(owner, typesByName)) names.add('RequestMapping');
    return names;
  };
  const hasLocalFeign = root.namedChildren.some(
    (node) =>
      node.type === 'annotation_type_declaration' &&
      node.childForFieldName('name')?.text === 'FeignClient',
  );
  const mappings = new Map<number, SpringTypeMapping>();
  return (owner: Parser.SyntaxNode): SpringTypeMapping => {
    let mapping = mappings.get(owner.id);
    if (!mapping) {
      mapping = readTypeMapping(owner, hasLocalFeign, directNamesOf(owner));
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
