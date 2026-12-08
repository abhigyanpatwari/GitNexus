import type { CaptureMatch } from 'gitnexus-shared';
import { nodeToCapture, walkNamedTree, type SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalName } from './identifiers.js';
import { splitSwiftImport } from './import-decomposer.js';
import { swiftQualifiedBaseTail } from './base-type.js';

const FRAMEWORKS = new Map([
  ['Environment', 'SwiftUI'],
  ['EnvironmentObject', 'SwiftUI'],
  ['StateObject', 'SwiftUI'],
  ['ObservedObject', 'SwiftUI'],
  ['Query', 'SwiftData'],
]);
const NOMINAL = new Set(['class_declaration', 'protocol_declaration', 'typealias_declaration']);
const LOCAL_SCOPE = new Set([
  'function_declaration',
  'init_declaration',
  'lambda_literal',
  'statements',
]);

export interface WrapperDeclaration {
  readonly path: string;
  readonly access?: string;
  readonly position: string;
  readonly conditional?: true;
}
export interface WrapperSite {
  readonly position: string;
  readonly owners: readonly string[];
  readonly wrapper: string;
  readonly module: string;
  readonly imported: boolean;
  readonly conditional?: true;
}
export interface SwiftWrapperFacts {
  readonly declarations: WrapperDeclaration[];
  readonly sites: WrapperSite[];
}

const position = (node: SyntaxNode) => `${node.startPosition.row + 1}:${node.startPosition.column}`;
const childOfType = (node: SyntaxNode, type: string) =>
  node.namedChildren.find((c) => c?.type === type);
const qualified = (owner: string, name: string) => (owner ? `${owner}.${name}` : name);

function declaredName(node: SyntaxNode): string | undefined {
  const name = node.childForFieldName('name') ?? childOfType(node, 'type_identifier');
  return name?.text.split('.').map(canonicalName).join('.');
}

function enclosingOwners(node: SyntaxNode, file: string): string[] {
  const parts: string[] = [];
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (NOMINAL.has(parent.type)) {
      const name = declaredName(parent);
      if (name) parts.push(name);
    } else if (LOCAL_SCOPE.has(parent.type)) parts.push(`#${file}:${position(parent)}`);
  }
  const owners = [''];
  for (const part of parts.reverse()) owners.push(qualified(owners.at(-1)!, part));
  return owners.reverse();
}

// The index has no compiler flags or SDK inventory. An import under an unknown
// condition cannot establish availability in an unconditional declaration.
type Condition = boolean | undefined;
const literals = new Map<string, boolean>([
  ['true', true],
  ['false', false],
]);
interface Branch {
  active: Condition;
  remaining: Condition;
}
function conjunction(a: Condition, b: Condition): Condition {
  return a === false || b === false ? false : a && b;
}
function advanceBranch(stack: Branch[], text: string) {
  const match = /^#(if|elseif|else|endif)\b(.*)$/u.exec(text);
  if (!match) return;
  const directive = match[1];
  if (directive === 'endif') {
    stack.pop();
    return;
  }
  if (directive === 'if') stack.push({ active: undefined, remaining: stack.at(-1)?.active });
  const branch = stack.at(-1);
  if (!branch) return;
  const condition = directive === 'else' || literals.get(match[2]!.trim());
  branch.active = conjunction(branch.remaining, condition);
  branch.remaining = conjunction(
    branch.remaining,
    condition === undefined ? undefined : !condition,
  );
}
function compilationBranches(root: SyntaxNode): Map<number, Condition> {
  const result = new Map<number, Condition>();
  const stack: Branch[] = [{ active: true, remaining: true }];
  for (const child of root.namedChildren) {
    if (!child) continue;
    if (child.type === 'directive') advanceBranch(stack, child.text);
    else result.set(child.startIndex, stack.at(-1)?.active);
  }
  return result;
}

function importsOf(
  root: SyntaxNode,
  branches: ReadonlyMap<number, boolean | undefined>,
): Set<string> {
  const imports = new Set<string>();
  for (const node of root.namedChildren) {
    if (!node || node.type !== 'import_declaration' || !branches.get(node.startIndex)) continue;
    const match = splitSwiftImport(node);
    const module = match?.['@import.source']?.text;
    const name = match?.['@import.name']?.text;
    if (module && name) imports.add(module === name ? module : `${module}.${name}`);
  }
  return imports;
}

function recordDeclaration(
  node: SyntaxNode,
  file: string,
  active: boolean | undefined,
  facts: SwiftWrapperFacts,
) {
  const name = declaredName(node);
  if (!name || node.childForFieldName('name')?.type === 'user_type') return; // extension
  const access = childOfType(node, 'modifiers')?.namedChildren.find(
    (c) => c?.type === 'visibility_modifier',
  )?.text;
  facts.declarations.push({
    path: qualified(enclosingOwners(node, file)[0]!, name),
    position: position(node),
    ...(access && { access }),
    ...(active === undefined && { conditional: true as const }),
  });
}

function wrapperOperand(attr: SyntaxNode, prop: SyntaxNode, name: string): SyntaxNode | undefined {
  if (name === 'Environment') {
    const arg = attr.namedChild(1);
    if (!arg || arg.text.startsWith('\\')) return;
    if (arg.type === 'comparison_expression') return arg.childForFieldName('lhs') ?? arg;
    return arg.childForFieldName('target') ?? arg;
  }
  let type = childOfType(prop, 'type_annotation')?.childForFieldName('name');
  while (type?.type === 'optional_type') type = type.childForFieldName('wrapped');
  if (name === 'Query') {
    if (type?.type === 'array_type') type = type.childForFieldName('name');
    else if (type && swiftQualifiedBaseTail(type)?.text === 'Array')
      type = childOfType(type, 'type_arguments')?.firstNamedChild;
  }
  return type ?? undefined;
}

function operandName(operand: SyntaxNode): SyntaxNode {
  if (operand.type === 'user_type') return swiftQualifiedBaseTail(operand) ?? operand;
  return operand.childForFieldName('suffix')?.childForFieldName('suffix') ?? operand;
}

function recordProperty(
  node: SyntaxNode,
  file: string,
  imports: ReadonlySet<string>,
  facts: SwiftWrapperFacts,
  out: CaptureMatch[],
  active: Condition,
) {
  const seen = new Set<string>();
  for (const attr of childOfType(node, 'modifiers')?.namedChildren ?? []) {
    const wrapper = attr?.type === 'attribute' ? attr.firstNamedChild : null;
    if (!attr || !wrapper) continue;
    const name = canonicalName(swiftQualifiedBaseTail(wrapper)?.text ?? '');
    const module = FRAMEWORKS.get(name);
    if (!module) continue;
    const operand = wrapperOperand(attr, node, name);
    if (!operand || seen.has(operand.text)) continue;
    seen.add(operand.text);
    out.push({
      '@reference.type': nodeToCapture('@reference.type', attr),
      '@reference.name': nodeToCapture('@reference.name', operandName(operand)),
    });
    facts.sites.push({
      position: position(attr),
      ...(active === undefined && { conditional: true as const }),
      owners: enclosingOwners(node, file),
      wrapper: wrapper.text.split('.').map(canonicalName).join('.'),
      module,
      imported: imports.has(module) || imports.has(`${module}.${name}`),
    });
  }
}

export function collectSwiftWrapperFacts(
  root: SyntaxNode,
  file: string,
  out: CaptureMatch[],
): SwiftWrapperFacts {
  const facts: SwiftWrapperFacts = { declarations: [], sites: [] };
  const branches = compilationBranches(root);
  const imports = importsOf(root, branches);
  for (const top of root.namedChildren) {
    if (!top) continue;
    const active = branches.get(top.startIndex);
    if (active === false) continue;
    walkNamedTree(top, (node) => {
      if (NOMINAL.has(node.type)) recordDeclaration(node, file, active, facts);
      if (node.type === 'property_declaration')
        recordProperty(node, file, imports, facts, out, active);
    });
  }
  return facts;
}
