import type { CaptureMatch } from 'gitnexus-shared';
import { nodeToCapture, walkNamedTree, type SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalName } from './identifiers.js';
import { isStaticMember } from './name-facts.js';
import { splitSwiftImport } from './import-decomposer.js';
import { nominalType, swiftWrapperOperand, type NominalType } from './wrapper-operand.js';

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

interface SortKey {
  readonly name: string;
  readonly access?: string;
}

export interface WrapperDeclaration {
  readonly sortKeys?: readonly SortKey[];
  readonly path: string;
  readonly access?: string;
  readonly position: string;
  readonly conditional?: true;
  readonly kind: string;
  readonly arity: number;
  readonly bounds?: readonly (string | null)[];
  readonly constrained?: true;
}
export interface WrapperSite {
  readonly position: string;
  readonly owners: readonly string[];
  readonly wrapper: string;
  readonly module: string;
  readonly operand?: NominalType;
  readonly companions?: readonly string[];
  readonly specialization?: readonly NominalType[];
  readonly sort?: readonly string[];
  readonly annotation?: NominalType;
  readonly array?: string;
  readonly detail?: string;
  readonly conditional?: true;
}
export interface SwiftWrapperFacts {
  readonly imports: string[];
  readonly reexports: string[];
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

interface LexicalOwner {
  readonly path: string;
  readonly end: number;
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
  const condition = directive === 'else' || literals.get(match[2].trim());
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

function importName(node: SyntaxNode): { name: string; reexport: boolean } | undefined {
  const match = splitSwiftImport(node);
  const module = match?.['@import.source']?.text.split('.').map(canonicalName).join('.');
  const name = match?.['@import.name']?.text.split('.').map(canonicalName).join('.');
  if (!module || !name) return;
  if (FRAMEWORKS.get(name) === module && !node.children.some((c) => c?.type === 'struct')) return;
  return {
    name: module === name ? module : `${module}.${name}`,
    reexport: match?.['@import.kind']?.text === 'reexport',
  };
}

function importsOf(root: SyntaxNode, branches: ReadonlyMap<number, Condition>) {
  const imports = new Set<string>();
  const reexports: string[] = [];
  for (const node of root.namedChildren) {
    if (!node || node.type !== 'import_declaration' || !branches.get(node.startIndex)) continue;
    const entry = importName(node);
    if (!entry) continue;
    imports.add(entry.name);
    if (entry.reexport) reexports.push(entry.name);
  }
  return { imports, reexports };
}

const accessLevels = new Set(['open', 'public', 'package', 'internal', 'fileprivate', 'private']);

function readAccess(node: SyntaxNode): string | undefined {
  return childOfType(node, 'modifiers')?.namedChildren.find(
    (part) => part?.type === 'visibility_modifier' && accessLevels.has(part.text),
  )?.text;
}

function instanceSortKeys(type: SyntaxNode): SortKey[] {
  const keys: SortKey[] = [];
  const body = type.childForFieldName('body');
  if (!body) return keys;
  for (const member of body.namedChildren) {
    if (member?.type !== 'property_declaration' || isStaticMember(member)) continue;
    const access = readAccess(member);
    for (const pattern of member.childrenForFieldName('name')) {
      const identifier = pattern?.childForFieldName('bound_identifier');
      if (identifier?.type === 'simple_identifier')
        keys.push({ name: canonicalName(identifier.text), access });
    }
  }
  return keys;
}

function recordDeclaration(
  node: SyntaxNode,
  path: string,
  active: Condition,
  facts: SwiftWrapperFacts,
) {
  if (node.childForFieldName('name')?.type === 'user_type') return; // extension
  const access = readAccess(node);
  const sortKeys = instanceSortKeys(node);
  const parameters = childOfType(node, 'type_parameters');
  const params =
    parameters?.namedChildren.filter((n): n is SyntaxNode => n?.type === 'type_parameter') ?? [];
  const bounds = params.map((param) => param.childForFieldName('name')?.text ?? null);
  const constrained =
    params.some((param, i) => param.namedChildCount > (bounds[i] ? 2 : 1)) ||
    Boolean(childOfType(node, 'type_constraints'));
  const kind = node.childForFieldName('declaration_kind')?.text ?? node.type;
  facts.declarations.push({
    kind,
    arity: params.length,
    ...(bounds.some(Boolean) && { bounds }),
    ...(sortKeys.length && { sortKeys }),
    ...(constrained && { constrained: true as const }),
    path,
    position: position(node),
    ...(access && { access }),
    ...(active === undefined && { conditional: true as const }),
  });
}

function recordParameter(node: SyntaxNode, owner: string, facts: SwiftWrapperFacts) {
  const name = node.firstNamedChild;
  if (!name) return;
  facts.declarations.push({
    path: qualified(owner, canonicalName(name.text)),
    position: position(node),
    kind: 'parameter',
    arity: 0,
  });
}

function recordProperty(
  node: SyntaxNode,
  owners: readonly LexicalOwner[],
  facts: SwiftWrapperFacts,
  out: CaptureMatch[],
  active: Condition,
) {
  const seen = new Set<string>();
  const attrs = childOfType(node, 'modifiers')?.namedChildren ?? [];
  const wrappers = attrs.flatMap((attr) => {
    const wrapper = attr?.type === 'attribute' ? attr.firstNamedChild : null;
    const type = nominalType(wrapper);
    const name = type?.at(-1)?.name;
    const module = FRAMEWORKS.get(name ?? '');
    return attr && type && name && module ? [{ attr, type, name, module }] : [];
  });
  const recognized = new Set(wrappers.map(({ attr }) => attr.startIndex));
  const companions = attrs.flatMap((node) =>
    node?.type === 'attribute' && !recognized.has(node.startIndex)
      ? [node.firstNamedChild?.text ?? '']
      : [],
  );
  for (const { attr, type, name, module } of wrappers) {
    const operand = swiftWrapperOperand(attr, node, name);
    if (!operand) continue;
    const siteKey = operand.anchor.text;
    if (seen.has(siteKey)) continue;
    seen.add(siteKey);
    const detail = wrappers.length > 1 ? 'unproven wrapper composition' : operand.detail;
    out.push({
      '@reference.type': nodeToCapture('@reference.type', attr),
      '@reference.name': nodeToCapture('@reference.name', operand.anchor),
    });
    facts.sites.push({
      position: position(attr),
      owners: [...owners.map((owner) => owner.path).reverse(), ''],
      ...(active === undefined && { conditional: true as const }),
      wrapper: type.map((p) => p.name).join('.'),
      module,
      ...(companions.length && { companions }),
      specialization: type.at(-1)?.args,
      sort: operand.sort,
      operand: operand.type,
      annotation: operand.annotation,
      array: operand.array,
      detail,
    });
  }
}

// Source ranges let the preorder walk discard completed owners and visit
// each declaration once, even in deeply nested types.
function recordSubtree(
  top: SyntaxNode,
  file: string,
  active: Condition,
  facts: SwiftWrapperFacts,
  out: CaptureMatch[],
) {
  const owners: LexicalOwner[] = [];
  walkNamedTree(top, (node) => {
    while (owners.length && owners.at(-1).end <= node.startIndex) owners.pop();
    const owner = owners.at(-1)?.path ?? '';
    if (NOMINAL.has(node.type)) {
      const name = declaredName(node);
      if (name) {
        const path = qualified(owner, name);
        recordDeclaration(node, path, active, facts);
        owners.push({ path, end: node.endIndex });
      }
    } else if (LOCAL_SCOPE.has(node.type)) {
      owners.push({ path: qualified(owner, `#${file}:${position(node)}`), end: node.endIndex });
    } else if (node.type === 'type_parameter') recordParameter(node, owner, facts);
    else if (node.type === 'property_declaration') recordProperty(node, owners, facts, out, active);
  });
}

export function collectSwiftWrapperFacts(
  root: SyntaxNode,
  file: string,
  out: CaptureMatch[],
): SwiftWrapperFacts {
  const branches = compilationBranches(root);
  const { imports, reexports } = importsOf(root, branches);
  const facts: SwiftWrapperFacts = {
    imports: [...imports],
    reexports,
    declarations: [],
    sites: [],
  };
  for (const top of root.namedChildren) {
    if (!top) continue;
    const active = branches.get(top.startIndex);
    if (active === false) continue;
    recordSubtree(top, file, active, facts, out);
  }
  return facts;
}
