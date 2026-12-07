import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { isSameNameOptionalBinding } from './signature-bindings.js';

interface ArrayContainer {
  readonly element: string;
  readonly optionalContainer: boolean;
}

interface ContainerLookupResult {
  readonly rawType: string;
  readonly containerUnwrapped: boolean;
}

function parseArrayContainer(rawType: string): ArrayContainer | undefined {
  let trimmed = rawType.trim();
  if (!trimmed) return undefined;
  const optWrapper = /^(?:Swift\.)?Optional<(.+)>$/.exec(trimmed);
  let optionalContainer = false;
  if (optWrapper) {
    optionalContainer = true;
    trimmed = optWrapper[1].trim();
  } else if (trimmed.endsWith('?') || trimmed.endsWith('!')) {
    optionalContainer = trimmed.endsWith('?');
    trimmed = trimmed.slice(0, -1).trimEnd();
  }
  const arrayMatch = /^(?:Swift\.)?Array<(.+)>$/.exec(trimmed);
  if (arrayMatch) {
    return { element: arrayMatch[1].trim(), optionalContainer };
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']') && !trimmed.includes(':')) {
    const element = trimmed.slice(1, -1).trim();
    if (element) return { element, optionalContainer };
  }
  return undefined;
}

function isOptionalElementType(element: string): boolean {
  const trimmed = element.trim();
  return (
    trimmed.endsWith('?') ||
    trimmed.endsWith('!') ||
    /^(?:Swift\.)?Optional<.+>$/.test(trimmed)
  );
}

function hasPostSubscriptUnwrap(subscript: SyntaxNode): boolean {
  const next = subscript.nextSibling;
  const parent = subscript.parent;
  return (
    next?.type === '?' ||
    next?.type === '!' ||
    (parent?.type === 'postfix_expression' && parent.lastChild?.text === '!')
  );
}

function rebindsSameOptionalName(stmt: SyntaxNode, name: string): boolean {
  return stmt
    .childrenForFieldName('bound_identifier')
    .some((id) => id.text === name && isSameNameOptionalBinding(id));
}

function shadowsWithDifferentBinding(stmt: SyntaxNode, name: string): boolean {
  return stmt
    .childrenForFieldName('bound_identifier')
    .some((id) => id.text === name && !isSameNameOptionalBinding(id));
}

function isThenBranchOfOptionalCondition(
  node: SyntaxNode,
  name: string,
): 'rebound' | 'shadowed' | undefined {
  const parent = node.parent;
  if (node.type !== 'statements' || !parent) return undefined;
  if (parent.type === 'for_statement') {
    const patternIdent = parent.childForFieldName('item')?.childForFieldName('bound_identifier');
    if (patternIdent?.text === name) return 'shadowed';
    const shadowed = parent
      .descendantsOfType('simple_identifier')
      .some((id) => id.text === name && id.parent?.type === 'pattern');
    return shadowed ? 'shadowed' : undefined;
  }
  if (parent.type !== 'if_statement' && parent.type !== 'while_statement') return undefined;
  const thenBody = parent.namedChildren.find((c) => c.type === 'statements');
  if (thenBody?.id !== node.id) return undefined;
  if (rebindsSameOptionalName(parent, name)) return 'rebound';
  return shadowsWithDifferentBinding(parent, name) ? 'shadowed' : undefined;
}

function hasClosureParameterShadow(lambda: SyntaxNode, name: string): boolean {
  if (lambda.type !== 'lambda_literal') return false;
  const sig = lambda.namedChildren.find((c) => c.type === 'lambda_function_signature');
  return (
    sig
      ?.descendantsOfType('simple_identifier')
      .some((id) => id.text === name && id.parent?.type === 'lambda_parameter') ?? false
  );
}

function propertyDeclaredType(
  decl: SyntaxNode,
  name: string,
): { readonly hasBinding: boolean; readonly rawType?: string } {
  if (decl.childForFieldName('name')?.childForFieldName('bound_identifier')?.text !== name) {
    return { hasBinding: false };
  }
  const annotation = decl.namedChildren.find((c) => c.type === 'type_annotation');
  return { hasBinding: true, rawType: annotation?.firstNamedChild?.text };
}

function scanClassBodyProperty(classNode: SyntaxNode, name: string): string | undefined {
  const body = classNode.childForFieldName('body');
  if (!body) return undefined;
  for (const child of body.namedChildren) {
    if (child.type !== 'property_declaration') continue;
    const prop = propertyDeclaredType(child, name);
    if (prop.hasBinding) return prop.rawType;
  }
  return undefined;
}

function scanPrecedingStatements(
  node: SyntaxNode,
  name: string,
): {
  readonly guardUnwrapped: boolean;
  readonly shadowed?: boolean;
  readonly local?: { readonly rawType?: string };
} {
  let guardUnwrapped = false;
  for (let prev = node.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
    if (prev.type === 'guard_statement') {
      if (rebindsSameOptionalName(prev, name)) {
        guardUnwrapped = true;
        continue;
      }
      if (shadowsWithDifferentBinding(prev, name)) return { guardUnwrapped, shadowed: true };
    }
    if (prev.type !== 'property_declaration') continue;
    const prop = propertyDeclaredType(prev, name);
    if (prop.hasBinding) return { guardUnwrapped, local: { rawType: prop.rawType } };
  }
  return { guardUnwrapped };
}

function lookupOwnerDeclaration(node: SyntaxNode, name: string): string | undefined {
  if (node.type === 'function_declaration' || node.type === 'init_declaration') {
    const parameter = swiftMethodConfig.extractParameters?.(node).find((p) => p.name === name);
    return parameter ? (parameter.rawType ?? '') : undefined;
  }
  if (node.type === 'class_declaration') {
    return scanClassBodyProperty(node, name);
  }
  return undefined;
}

interface StatementStep {
  readonly done: boolean;
  readonly unwrapped: boolean;
  readonly found?: ContainerLookupResult;
}

function inspectStatementNode(
  node: SyntaxNode,
  name: string,
  containerUnwrapped: boolean,
): StatementStep {
  if (hasClosureParameterShadow(node, name)) return { done: true, unwrapped: containerUnwrapped };
  const cond = isThenBranchOfOptionalCondition(node, name);
  if (cond === 'shadowed') return { done: true, unwrapped: containerUnwrapped };
  let unwrapped = containerUnwrapped || cond === 'rebound';
  if (node.parent?.type !== 'statements') return { done: false, unwrapped };
  const scan = scanPrecedingStatements(node, name);
  if (scan.guardUnwrapped) unwrapped = true;
  if (scan.shadowed) return { done: true, unwrapped };
  if (scan.local) {
    const found =
      scan.local.rawType !== undefined
        ? { rawType: scan.local.rawType, containerUnwrapped: unwrapped }
        : undefined;
    return { done: true, unwrapped, found };
  }
  return { done: false, unwrapped };
}

function findEnclosingContainer(
  site: SyntaxNode,
  name: string,
): ContainerLookupResult | undefined {
  let containerUnwrapped = false;
  for (let node: SyntaxNode | null = site; node; node = node.parent) {
    const step = inspectStatementNode(node, name, containerUnwrapped);
    containerUnwrapped = step.unwrapped;
    if (step.done) return step.found;
    const declared = lookupOwnerDeclaration(node, name);
    if (declared !== undefined) return { rawType: declared, containerUnwrapped };
  }
  return undefined;
}

/** A named Array container can supply new element evidence only across a
 * valid access. Optional chaining on the container does not unwrap its element. */
export function swiftOptionalIndexAllowed(subscript: SyntaxNode): boolean {
  const base = subscript.firstNamedChild;
  if (base?.type !== 'simple_identifier') return true;
  const info = findEnclosingContainer(subscript, base.text);
  if (!info) return true;
  const container = parseArrayContainer(info.rawType);
  if (!container) return true;
  if (
    container.optionalContainer &&
    !subscript.children.some((c) => c.type === '?' || c.type === '!') &&
    !info.containerUnwrapped
  ) {
    return false;
  }
  if (isOptionalElementType(container.element)) {
    return hasPostSubscriptUnwrap(subscript);
  }
  return true;
}
