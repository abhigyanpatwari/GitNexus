import type Parser from 'tree-sitter';
import { normalizeExtractedRoutePath } from '../../route-extractors/route-path.js';
import {
  isClassLevelMappingAnnotation,
  isRouteMemberKey,
  unquoteSpringLiteral,
} from '../../route-extractors/spring-shared.js';

const namedTypes = new Set([
  'class_declaration',
  'interface_declaration',
  'record_declaration',
  'enum_declaration',
  'annotation_type_declaration',
]);

/** An anonymous class body owns its methods even though it has no named declaration. */
export function springMethodOwner(method: Parser.SyntaxNode): Parser.SyntaxNode | null {
  for (let node = method.parent; node; node = node.parent) {
    if (namedTypes.has(node.type)) return node;
    if (node.type === 'object_creation_expression' || node.type === 'enum_constant') return null;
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
    if (node.type === 'type_identifier' || node.type === 'scoped_type_identifier') {
      out.push(node.text.split('.').pop() ?? node.text);
      return;
    }
    for (const child of node.namedChildren) visit(child);
  };
  visit(interfacesNode);
  return out;
}

/** Direct `method_declaration` children of a type (not methods of nested types). */
export function directMethods(typeNode: Parser.SyntaxNode): Parser.SyntaxNode[] {
  const out: Parser.SyntaxNode[] = [];
  const visit = (node: Parser.SyntaxNode): void => {
    for (const child of node.namedChildren) {
      if (child.type === 'method_declaration') {
        out.push(child);
        continue;
      }
      // Don't descend into a nested type — its methods aren't this type's.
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

function readTypeMapping(owner: Parser.SyntaxNode, hasLocalFeign: boolean) {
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
    (ann) =>
      !['RestController', 'Controller', 'FeignClient'].includes(annotationName(ann)) &&
      ann.id !== mvc?.id,
  );
  return {
    prefix,
    clientPrefix,
    isFeign: client !== undefined,
    localFeign: client?.childForFieldName('name')?.text === 'FeignClient' && hasLocalFeign,
    rejectedClient: !!client && !!mvc,
    permitsEmptyFold: !mayBeComposed && (!!mvc || !indirect),
  };
}

export type SpringTypeMapping = ReturnType<typeof readTypeMapping>;

/** Syntax node IDs and their inferred prefixes are local to one parsed tree. */
export function springTypeMappings(root: Parser.SyntaxNode) {
  const hasLocalFeign = root.namedChildren.some(
    (node) =>
      node.type === 'annotation_type_declaration' &&
      node.childForFieldName('name')?.text === 'FeignClient',
  );
  const mappings = new Map<number, SpringTypeMapping>();
  return (owner: Parser.SyntaxNode): SpringTypeMapping => {
    let mapping = mappings.get(owner.id);
    if (!mapping) {
      mapping = readTypeMapping(owner, hasLocalFeign);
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
