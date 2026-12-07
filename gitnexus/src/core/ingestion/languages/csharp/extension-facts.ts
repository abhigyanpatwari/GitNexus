import type {
  ParsedFile,
  Range,
  ReferenceSite,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { csharpMethodConfig } from '../../method-extractors/configs/csharp.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

export interface ExtensionArgument {
  type: string;
  name?: string;
  mode?: string;
  variable?: string;
  writable?: boolean;
  integer?: string;
}

export interface ExtensionParameter {
  type: string;
  name: string;
  mode?: string;
  optional: boolean;
  variadic: boolean;
}

export interface ExtensionSignature {
  parameters: ExtensionParameter[];
  privateMember: boolean;
  fileLocal: boolean;
  byRefReceiver: boolean;
  constraints: string[];
}

interface ScalarMember {
  type: string;
  writable: boolean;
}
export interface ExtensionImport {
  path: string;
  staticClass?: boolean;
}

interface FileFacts {
  calls: Record<string, ExtensionArgument[]>;
  signatures: Record<string, ExtensionSignature>;
  nonInvocable: Record<string, ScalarMember>;
  memberTypes: Record<string, string>;
  valueTypes: Record<string, 'boxable' | 'ref'>;
  restrictedParameters: Record<string, true>;
  functionVariables: Record<string, Record<string, ScalarMember>>;
}

function position(range: Pick<Range, 'startLine' | 'startCol'>): string {
  return `${range.startLine}:${range.startCol}`;
}

function nodePosition(node: SyntaxNode): string {
  return `${node.startPosition.row + 1}:${node.startPosition.column}`;
}

// Extraction and collection are synchronous in both the worker and local paths.
// Keep only the current file until its facts are attached to the ParsedFile.
let pending: { path: string; facts: FileFacts } | undefined;

export function beginExtensionFacts(path: string): FileFacts {
  const facts: FileFacts = {
    calls: {},
    signatures: {},
    nonInvocable: {},
    memberTypes: {},
    valueTypes: {},
    restrictedParameters: {},
    functionVariables: {},
  };
  pending = { path, facts };
  return facts;
}

export function collectExtensionFacts(path: string): FileFacts | undefined {
  if (pending?.path !== path) return undefined;
  const facts = pending.facts;
  pending = undefined;
  return facts;
}

function hasModifier(node: SyntaxNode, text: string): boolean {
  return node.namedChildren.some((child) => child.type === 'modifier' && child.text === text);
}

function extensionSignature(method: SyntaxNode): ExtensionSignature | undefined {
  const receiver = method.childForFieldName('parameters')?.firstNamedChild;
  if (!receiver || !hasModifier(receiver, 'this')) return undefined;
  const owner = method.parent?.parent;
  if (owner?.type !== 'class_declaration' || !hasModifier(owner, 'static')) return undefined;
  if (
    !hasModifier(method, 'static') ||
    owner.namedChildren.some((c) => c.type === 'type_parameter_list')
  )
    return undefined;
  const container = owner.parent;
  if (container?.type !== 'compilation_unit' && container?.parent?.type !== 'namespace_declaration')
    return undefined;
  const params = csharpMethodConfig.extractParameters?.(method) ?? [];
  if (!params[0]?.type?.startsWith('this ')) return undefined;
  return {
    privateMember: !hasModifier(method, 'public') && !hasModifier(method, 'internal'),
    fileLocal: hasModifier(owner, 'file'),
    byRefReceiver: hasModifier(receiver, 'ref'),
    constraints: method.namedChildren
      .filter((c) => c.type === 'type_parameter_constraints_clause')
      .map((c) => c.text.replace(/\s+/gu, '')),
    parameters: params.map((p) => ({
      type: p.rawType ?? '',
      name: p.name,
      mode: /^(ref|out|in)\s/u.exec(p.type ?? '')?.[1],
      optional: p.isOptional === true,
      variadic: p.isVariadic === true,
    })),
  };
}

const ALWAYS_NON_INVOCABLE_TYPES = new Set(['array_type', 'tuple_type']);
const NAMED_MEMBER_TYPES = new Set([
  'identifier',
  'qualified_name',
  'alias_qualified_name',
  'generic_name',
]);

function isNonDynamicPredefined(type: SyntaxNode): boolean {
  if (type.type === 'predefined_type') return type.text !== 'dynamic';
  if (type.type !== 'nullable_type') return false;
  const inner = type.firstNamedChild;
  return inner?.type === 'predefined_type' && inner.text !== 'dynamic';
}

// A scalar, array, or tuple field/property cannot be invoked. A mutable static
// field also provides unambiguous storage for a directly named ref/out argument.
function scalarMember(property: SyntaxNode): ScalarMember | undefined {
  const declaration = property.namedChildren.find((c) => c.type === 'variable_declaration');
  const type = (declaration ?? property).childForFieldName('type');
  if (!type) return undefined;
  if (!isNonDynamicPredefined(type) && !ALWAYS_NON_INVOCABLE_TYPES.has(type.type)) {
    return undefined;
  }
  const writable =
    !!declaration &&
    hasModifier(property, 'static') &&
    !hasModifier(property, 'const') &&
    !hasModifier(property, 'readonly');
  return { type: type.text, writable };
}

function nominalMemberType(property: SyntaxNode): string | undefined {
  const declaration = property.namedChildren.find((c) => c.type === 'variable_declaration');
  let type = (declaration ?? property).childForFieldName('type');
  if (type?.type === 'nullable_type') type = type.firstNamedChild;
  if (!type || !NAMED_MEMBER_TYPES.has(type.type)) return undefined;
  let spelling = type.text.replace(/^global\s*::\s*/u, 'global::').trim();
  const generic = spelling.indexOf('<');
  if (generic >= 0) spelling = spelling.slice(0, generic);
  spelling = spelling.replace(/[?\s]/gu, '');
  return spelling.length > 0 ? spelling : undefined;
}

function isWritableLocalDeclaration(statement: SyntaxNode): boolean {
  if (statement.type !== 'local_declaration_statement') return false;
  if (hasModifier(statement, 'const')) return false;
  return !statement.children.some((c) => c.type === 'const' || c.type === 'using');
}

const NESTED_CALLABLE_TYPES = new Set([
  'method_declaration',
  'constructor_declaration',
  'destructor_declaration',
  'operator_declaration',
  'conversion_operator_declaration',
  'local_function_statement',
  'lambda_expression',
  'anonymous_method_expression',
]);

function normalizeArrayRank(text: string): string {
  if (!text.includes('[')) return text;
  return text.replace(/\[[^[\]]*\]/gu, (bracket) => {
    let commas = 0;
    for (const ch of bracket) {
      if (ch === ',') commas++;
    }
    return `[${','.repeat(commas)}]`;
  });
}

function normalizeLocalType(typeNode: SyntaxNode): string {
  const text = typeNode.text.trim();
  if (typeNode.type === 'array_type') {
    return normalizeArrayRank(text.replaceAll(/\s+/gu, ''));
  }
  return normalizeArrayRank(text);
}

function setLocalVariable(
  vars: Record<string, ScalarMember>,
  name: string,
  entry: ScalarMember,
): void {
  const existing = vars[name];
  if (existing && existing.type !== entry.type) {
    vars[name] = { type: '', writable: false };
    return;
  }
  vars[name] = entry;
}

function findParamsBinding(
  paramList: SyntaxNode,
  paramsIndex: number,
): { typeNode: SyntaxNode; nameNode: SyntaxNode; nextIndex: number } | undefined {
  let typeNode: SyntaxNode | null = null;
  for (let j = paramsIndex + 1; j < paramList.childCount; j++) {
    const sibling = paramList.child(j);
    if (!sibling?.isNamed || sibling.type === 'parameter') continue;
    if (!typeNode) {
      typeNode = sibling;
    } else if (sibling.type === 'identifier') {
      return { typeNode, nameNode: sibling, nextIndex: j };
    }
  }
  return undefined;
}

function recordSingleParameter(param: SyntaxNode, vars: Record<string, ScalarMember>): void {
  const name = param.childForFieldName('name')?.text;
  const typeNode = param.childForFieldName('type');
  if (!name || !typeNode) return;
  const restricted = param.namedChildren.some(
    (c) => c.type === 'modifier' && c.text !== 'ref' && c.text !== 'params',
  );
  setLocalVariable(vars, name, { type: normalizeLocalType(typeNode), writable: !restricted });
}

function recordCallableParameters(fn: SyntaxNode, vars: Record<string, ScalarMember>): void {
  const paramList = fn.childForFieldName('parameters');
  if (!paramList) return;
  for (let i = 0; i < paramList.childCount; i++) {
    const child = paramList.child(i);
    if (!child) continue;
    if (child.type === 'parameter') {
      recordSingleParameter(child, vars);
    } else if (!child.isNamed && child.type === 'params') {
      const match = findParamsBinding(paramList, i);
      if (!match) continue;
      i = match.nextIndex;
      setLocalVariable(vars, match.nameNode.text, {
        type: normalizeLocalType(match.typeNode),
        writable: true,
      });
    }
  }
}

function inferredDeclaratorType(
  declarator: SyntaxNode,
  vars: Record<string, ScalarMember>,
): string {
  const rhs = declarator.lastNamedChild;
  if (!rhs) return '';
  if (rhs.type === 'object_creation_expression' || rhs.type === 'array_creation_expression') {
    const createdType = rhs.childForFieldName('type');
    return createdType ? normalizeLocalType(createdType) : '';
  }
  if (rhs.type === 'identifier') return vars[rhs.text]?.type ?? '';
  return '';
}

function recordLocalDeclaration(stmt: SyntaxNode, vars: Record<string, ScalarMember>): void {
  const decl = stmt.namedChildren.find((c) => c.type === 'variable_declaration');
  const typeNode = decl?.childForFieldName('type');
  if (!decl || !typeNode) return;
  const writable = isWritableLocalDeclaration(stmt);
  for (const child of decl.namedChildren) {
    if (child.type !== 'variable_declarator') continue;
    const name = child.childForFieldName('name')?.text;
    if (!name) continue;
    const type =
      typeNode.type === 'implicit_type'
        ? inferredDeclaratorType(child, vars)
        : normalizeLocalType(typeNode);
    setLocalVariable(vars, name, { type, writable });
  }
}

function walkCallableLocals(node: SyntaxNode, vars: Record<string, ScalarMember>): void {
  for (const child of node.namedChildren) {
    if (child.type === 'local_declaration_statement') {
      recordLocalDeclaration(child, vars);
    } else if (!NESTED_CALLABLE_TYPES.has(child.type)) {
      walkCallableLocals(child, vars);
    }
  }
}

function recordFunctionVariables(facts: FileFacts, fn: SyntaxNode): void {
  const vars: Record<string, ScalarMember> = {};
  recordCallableParameters(fn, vars);
  const body = fn.childForFieldName('body');
  if (body) walkCallableLocals(body, vars);
  if (Object.keys(vars).length > 0) facts.functionVariables[nodePosition(fn)] = vars;
}

export function recordExtensionDeclaration(
  facts: FileFacts,
  nodes: Record<string, SyntaxNode>,
): void {
  const fnScope = nodes['@scope.function'];
  if (fnScope) recordFunctionVariables(facts, fnScope);
  const parameter = nodes['@type-binding.parameter'];
  if (
    parameter?.namedChildren.some(
      (c) => c.type === 'modifier' && c.text !== 'ref' && c.text !== 'params',
    )
  ) {
    facts.restrictedParameters[nodePosition(parameter)] = true;
  }
  const name = nodes['@declaration.name'];
  if (!name) return;
  const method = nodes['@declaration.method'];
  if (method) {
    const signature = extensionSignature(method);
    if (signature) facts.signatures[nodePosition(name)] = signature;
  }
  const value =
    nodes['@declaration.struct'] ?? nodes['@declaration.enum'] ?? nodes['@declaration.record'];
  if (
    value &&
    (value.type !== 'record_declaration' || value.children.some((c) => c.type === 'struct'))
  ) {
    facts.valueTypes[nodePosition(name)] = hasModifier(value, 'ref') ? 'ref' : 'boxable';
  }
  const property = nodes['@declaration.property'];
  if (!property) return;
  const scalar = scalarMember(property);
  if (scalar !== undefined) {
    facts.nonInvocable[nodePosition(name)] = scalar;
    return;
  }
  const named = nominalMemberType(property);
  if (named !== undefined) facts.memberTypes[nodePosition(name)] = named;
}

export function recordExtensionCall(
  facts: FileFacts,
  name: SyntaxNode,
  args: readonly SyntaxNode[],
  types: readonly string[],
  typeOf: (expr: SyntaxNode) => string,
): void {
  if (!args.length) return;
  const values = args.map((arg, i) => {
    const expr = arg.lastNamedChild;
    const label = arg.childForFieldName('name');
    const value: ExtensionArgument = { type: label && expr ? typeOf(expr) : types[i] };
    if (label) value.name = label.text;
    const mode = arg.children.find((child) => ['ref', 'out', 'in'].includes(child.type));
    if (mode) value.mode = mode.type;
    if (expr?.type === 'identifier') value.variable = expr.text;
    if (expr?.type === 'integer_literal') value.integer = expr.text;
    if (expr?.type === 'default_expression' && expr.text === 'default') value.type = 'default';
    return value;
  });
  if (values.some((v) => v.name || v.mode || v.variable || v.integer || v.type === 'default')) {
    facts.calls[nodePosition(name)] = values;
  }
}

interface ExtensionScope {
  files: ReadonlyMap<string, FileFacts>;
  tiers: Map<ScopeId, readonly (readonly ExtensionImport[])[]>;
}

// Scoped to one finalized workspace, including parse-cache replays.
const workspaces = new WeakMap<ScopeResolutionIndexes['scopeTree'], ExtensionScope>();

export function installExtensionFacts(
  scopes: ScopeResolutionIndexes,
  files: readonly ParsedFile[],
): void {
  if (!scopes.scopeTree) return;
  const byFile = new Map<string, FileFacts>();
  for (const parsed of files) {
    const facts = parsed.captureSideChannel as FileFacts | undefined;
    if (facts?.calls && facts.signatures && facts.nonInvocable) byFile.set(parsed.filePath, facts);
  }
  workspaces.set(scopes.scopeTree, { files: byFile, tiers: new Map() });
}

export function extensionLookupTiers(
  scopes: ScopeResolutionIndexes,
): ExtensionScope['tiers'] | undefined {
  return workspaces.get(scopes.scopeTree)?.tiers;
}

// A by-value, ref, or params parameter is writable storage. An in, ref readonly
// or possibly unassigned out parameter cannot supply that proof.
export function writableParameter(
  ref: TypeRef | undefined,
  path: string,
  scopes: ScopeResolutionIndexes,
): boolean {
  if (ref?.source !== 'parameter-annotation' || !ref.bindingRange) return false;
  if (scopes.scopeTree.getScope(ref.declaredAtScope)?.filePath !== path) return false;
  const restricted = workspaces.get(scopes.scopeTree)?.files.get(path)?.restrictedParameters;
  return !!restricted && !restricted[position(ref.bindingRange)];
}

export function functionVariableOf(
  caller: ScopeId,
  name: string,
  scopes: ScopeResolutionIndexes,
): ScalarMember | undefined {
  const files = workspaces.get(scopes.scopeTree)?.files;
  if (!files) return undefined;
  const visited = new Set<ScopeId>();
  let current: ScopeId | null = caller;
  while (current !== null && !visited.has(current)) {
    visited.add(current);
    const scope = scopes.scopeTree.getScope(current);
    if (!scope || (scope.kind !== 'Function' && scope.kind !== 'Block')) break;
    const found = files.get(scope.filePath)?.functionVariables?.[position(scope.range)]?.[name];
    if (found) return found;
    current = scope.parent;
  }
  return undefined;
}

export function signatureOf(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): ExtensionSignature | undefined {
  const facts = workspaces.get(scopes.scopeTree)?.files.get(def.filePath);
  return def.nameRange && facts?.signatures[position(def.nameRange)];
}

export function valueTypeOf(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): 'boxable' | 'ref' | undefined {
  if (!def.nameRange) return undefined;
  return workspaces.get(scopes.scopeTree)?.files.get(def.filePath)?.valueTypes?.[
    position(def.nameRange)
  ];
}

export function scalarMemberOf(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): ScalarMember | undefined {
  const facts = workspaces.get(scopes.scopeTree)?.files.get(def.filePath);
  return def.nameRange && facts?.nonInvocable[position(def.nameRange)];
}

export function memberTypeOf(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): string | undefined {
  const facts = workspaces.get(scopes.scopeTree)?.files.get(def.filePath);
  return def.nameRange && facts?.memberTypes?.[position(def.nameRange)];
}

export function extensionArguments(
  scopes: ScopeResolutionIndexes,
  path: string,
  site: ReferenceSite,
): readonly ExtensionArgument[] | undefined {
  const file = workspaces.get(scopes.scopeTree)?.files.get(path);
  if (!file || !site.nameRange) return undefined;
  return file.calls[position(site.nameRange)] ?? site.argumentTypes?.map((type) => ({ type }));
}
