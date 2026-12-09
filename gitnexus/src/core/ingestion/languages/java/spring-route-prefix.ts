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

function directMappingNames(root: Parser.SyntaxNode): ReadonlySet<string> {
  const names = new Set([REQUEST_MAPPING]);
  if (!importsRequestMapping(root)) return names;
  const local = root
    .descendantsOfType('annotation_type_declaration')
    .some((node) => node.childForFieldName('name')?.text === 'RequestMapping');
  if (!local) names.add('RequestMapping');
  return names;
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
  const directNames = directMappingNames(root);
  const hasLocalFeign = root.namedChildren.some(
    (node) =>
      node.type === 'annotation_type_declaration' &&
      node.childForFieldName('name')?.text === 'FeignClient',
  );
  const mappings = new Map<number, SpringTypeMapping>();
  return (owner: Parser.SyntaxNode): SpringTypeMapping => {
    let mapping = mappings.get(owner.id);
    if (!mapping) {
      mapping = readTypeMapping(owner, hasLocalFeign, directNames);
      mappings.set(owner.id, mapping);
    }
    return mapping;
  };
}

/** Ingestion stores one prefix. A known root arm keeps the method-relative route valid. */
export function ingestionPrefix(prefix: PrefixArms | undefined): string | null {
  if (!prefix) return '';
  if (prefix.paths.includes('') || prefix.paths.includes('/')) return '';
  if (!prefix.complete || !prefix.paths.length) return null;
  const first = prefix.paths[0];
  const identity = normalizeExtractedRoutePath('', first);
  return prefix.paths.every((path) => normalizeExtractedRoutePath('', path) === identity)
    ? first
    : null;
}
