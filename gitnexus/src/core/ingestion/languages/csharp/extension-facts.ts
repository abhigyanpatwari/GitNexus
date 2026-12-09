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
  assigned?: boolean;
  localShadow?: boolean;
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
  writableFields: Record<string, true>;
  valueTypes: Record<string, 'boxable' | 'ref'>;
  restrictedParameters: Record<string, true>;
}

function position(range: Pick<Range, 'startLine' | 'startCol'>): string {
  return `${range.startLine}:${range.startCol}`;
}

function nodePosition(node: SyntaxNode): string {
  return `${node.startPosition.row + 1}:${node.startPosition.column}`;
}

function ownGet<T>(record: Record<string, T> | undefined, key: string): T | undefined {
  return record !== undefined && Object.hasOwn(record, key) ? record[key] : undefined;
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
    writableFields: {},
    valueTypes: {},
    restrictedParameters: {},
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
  const spelling = type.text
    .replace(/^global\s*::\s*/u, 'global::')
    .replace(/[?\s]/gu, '');
  return spelling.length > 0 ? spelling : undefined;
}

function isWritableLocalDeclaration(statement: SyntaxNode): boolean {
  if (statement.type !== 'local_declaration_statement') return false;
  if (hasModifier(statement, 'const')) return false;
  return !statement.children.some((c) => c.type === 'const' || c.type === 'using');
}

const CALLABLE_TYPES = new Set([
  'method_declaration',
  'constructor_declaration',
  'destructor_declaration',
  'operator_declaration',
  'conversion_operator_declaration',
  'local_function_statement',
  'lambda_expression',
  'anonymous_method_expression',
]);

const TYPE_CONTAINER_TYPES = new Set([
  'class_declaration',
  'struct_declaration',
  'record_declaration',
  'interface_declaration',
  'enum_declaration',
]);

interface LocalVarState {
  type: string;
  writable: boolean;
  assigned: boolean;
}

function normalizeArrayTypeNode(node: SyntaxNode): string {
  const ranks: string[] = [];
  let base: SyntaxNode | null = node;
  while (base?.type === 'array_type') {
    const rankNode = base.childForFieldName('rank');
    let commas = 0;
    if (rankNode) {
      for (let i = 0; i < rankNode.childCount; i++) {
        const ch = rankNode.child(i);
        if (ch && !ch.isNamed && ch.type === ',') commas++;
      }
    }
    ranks.unshift(`[${','.repeat(commas)}]`);
    base = base.childForFieldName('type');
  }
  const baseText = base ? normalizeLocalType(base) : '';
  return baseText + ranks.join('');
}

function normalizeLocalType(typeNode: SyntaxNode): string {
  if (typeNode.type === 'array_type') return normalizeArrayTypeNode(typeNode);
  if (typeNode.type === 'nullable_type') {
    const inner = typeNode.firstNamedChild;
    return inner ? `${normalizeLocalType(inner)}?` : typeNode.text.replace(/\s+/gu, '');
  }
  return typeNode.text.replace(/^global\s*::\s*/u, 'global::').replace(/\s+/gu, '');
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

function recordCallableParametersIntoMap(fn: SyntaxNode, vars: Map<string, LocalVarState>): void {
  if (fn.type === 'lambda_expression') {
    const singleParam = fn.childForFieldName('parameter');
    if (singleParam?.type === 'identifier') {
      vars.set(singleParam.text, { type: '', writable: true, assigned: true });
    }
  }
  const paramList = fn.childForFieldName('parameters');
  if (!paramList) return;
  for (let i = 0; i < paramList.childCount; i++) {
    const child = paramList.child(i);
    if (!child) continue;
    if (child.type === 'parameter') {
      const name = child.childForFieldName('name')?.text;
      const typeNode = child.childForFieldName('type');
      if (!name || !typeNode) continue;
      const isOut = hasModifier(child, 'out');
      const isReadonly = child.namedChildren.some(
        (c) => c.type === 'modifier' && c.text !== 'ref' && c.text !== 'out' && c.text !== 'params',
      );
      vars.set(name, {
        type: normalizeLocalType(typeNode),
        writable: !isReadonly,
        assigned: !isOut,
      });
    } else if (!child.isNamed && child.type === 'params') {
      const match = findParamsBinding(paramList, i);
      if (!match) continue;
      i = match.nextIndex;
      vars.set(match.nameNode.text, {
        type: normalizeLocalType(match.typeNode),
        writable: true,
        assigned: true,
      });
    }
  }
}

function inferredDeclaratorType(
  declarator: SyntaxNode,
  vars: ReadonlyMap<string, LocalVarState>,
): string {
  const rhs = declarator.lastNamedChild;
  if (!rhs || declarator.namedChildCount < 2) return '';
  if (rhs.type === 'object_creation_expression' || rhs.type === 'array_creation_expression') {
    const createdType = rhs.childForFieldName('type');
    return createdType ? normalizeLocalType(createdType) : '';
  }
  if (rhs.type === 'identifier') return vars.get(rhs.text)?.type ?? '';
  return '';
}

function recordVariableDeclaration(
  decl: SyntaxNode,
  writable: boolean,
  vars: Map<string, LocalVarState>,
  forceUnassigned = false,
): void {
  const typeNode = decl.childForFieldName('type');
  if (!typeNode) return;
  for (const child of decl.namedChildren) {
    if (child.type !== 'variable_declarator') continue;
    const name = child.childForFieldName('name')?.text;
    if (!name) continue;
    const hasInit = !forceUnassigned && child.namedChildCount > 1;
    const type =
      typeNode.type === 'implicit_type'
        ? hasInit
          ? inferredDeclaratorType(child, vars)
          : ''
        : normalizeLocalType(typeNode);
    vars.set(name, { type, writable, assigned: hasInit });
  }
}

function recordInlineOutDeclarations(
  node: SyntaxNode,
  vars: Map<string, LocalVarState>,
): void {
  if (CALLABLE_TYPES.has(node.type)) return;
  if (node.type === 'declaration_expression') {
    const typeNode = node.childForFieldName('type');
    const name = node.childForFieldName('name')?.text;
    if (name && typeNode) {
      vars.set(name, {
        type: typeNode.type === 'implicit_type' ? '' : normalizeLocalType(typeNode),
        writable: true,
        assigned: true,
      });
    }
    return;
  }
  for (const child of node.namedChildren) {
    recordInlineOutDeclarations(child, vars);
  }
}

function markUnconditionalAssignments(
  stmt: SyntaxNode,
  vars: Map<string, LocalVarState>,
): void {
  if (stmt.type === 'expression_statement') {
    const expr = stmt.firstNamedChild;
    if (expr?.type === 'assignment_expression') {
      const left = expr.childForFieldName('left');
      if (left?.type === 'identifier') {
        const current = vars.get(left.text);
        if (current) current.assigned = true;
      }
      return;
    }
    if (expr?.type === 'invocation_expression' || expr?.type === 'object_creation_expression') {
      const args = expr.childForFieldName('arguments')?.namedChildren ?? [];
      for (const arg of args) {
        if (arg.type !== 'argument') continue;
        if (!arg.children.some((c) => c.type === 'out')) continue;
        const target = arg.lastNamedChild;
        if (target?.type === 'identifier') {
          const current = vars.get(target.text);
          if (current) current.assigned = true;
        }
      }
    }
    return;
  }
  if (stmt.type === 'block') {
    for (const inner of stmt.namedChildren) {
      if (inner.type === 'expression_statement' || inner.type === 'if_statement') {
        markUnconditionalAssignments(inner, vars);
      }
    }
    return;
  }
  if (stmt.type === 'if_statement') {
    const consequence = stmt.childForFieldName('consequence');
    const alternative = stmt.childForFieldName('alternative');
    if (!consequence || !alternative) return;
    for (const [name, state] of vars) {
      if (state.assigned) continue;
      if (
        statementAssignsVariable(consequence, name) &&
        statementAssignsVariable(alternative, name)
      ) {
        state.assigned = true;
      }
    }
  }
}

function statementAssignsVariable(node: SyntaxNode, varName: string): boolean {
  if (node.type === 'expression_statement') {
    const expr = node.firstNamedChild;
    if (expr?.type === 'assignment_expression') {
      const left = expr.childForFieldName('left');
      return left?.type === 'identifier' && left.text === varName;
    }
    if (expr?.type === 'invocation_expression' || expr?.type === 'object_creation_expression') {
      const args = expr.childForFieldName('arguments')?.namedChildren ?? [];
      return args.some(
        (arg) =>
          arg.type === 'argument' &&
          arg.children.some((c) => c.type === 'out') &&
          arg.lastNamedChild?.type === 'identifier' &&
          arg.lastNamedChild.text === varName,
      );
    }
    return false;
  }
  if (node.type === 'block') {
    return node.namedChildren.some((inner) => statementAssignsVariable(inner, varName));
  }
  if (node.type === 'if_statement') {
    const consequence = node.childForFieldName('consequence');
    const alternative = node.childForFieldName('alternative');
    return (
      !!consequence &&
      !!alternative &&
      statementAssignsVariable(consequence, varName) &&
      statementAssignsVariable(alternative, varName)
    );
  }
  return false;
}

/** Resolve a call-argument identifier against the lexical scopes active at `expr`.
 *  Walks top-down from the enclosing member declaration to `expr`, honoring blocks,
 *  nested callables, declaration order, writability, and definite assignment. */
function resolveLexicalVariableAtCall(
  expr: SyntaxNode,
  name: string,
): LocalVarState | undefined {
  const ancestors: SyntaxNode[] = [];
  let cur: SyntaxNode | null = expr;
  while (cur) {
    ancestors.push(cur);
    if (TYPE_CONTAINER_TYPES.has(cur.type) || cur.type === 'compilation_unit') break;
    cur = cur.parent;
  }
  const vars = new Map<string, LocalVarState>();
  for (let idx = ancestors.length - 1; idx >= 1; idx--) {
    const frame = ancestors[idx];
    const next = ancestors[idx - 1];
    if (CALLABLE_TYPES.has(frame.type)) {
      recordCallableParametersIntoMap(frame, vars);
      continue;
    }
    if (frame.type === 'for_statement') {
      const initDecl = frame.namedChildren.find((c) => c.type === 'variable_declaration');
      if (initDecl && next !== initDecl) recordVariableDeclaration(initDecl, true, vars);
      continue;
    }
    if (frame.type === 'foreach_statement') {
      const body = frame.childForFieldName('body');
      const left = frame.childForFieldName('left');
      const typeNode = frame.childForFieldName('type');
      if (body && next === body && left?.type === 'identifier' && typeNode) {
        const type = typeNode.type === 'implicit_type' ? '' : normalizeLocalType(typeNode);
        vars.set(left.text, { type, writable: false, assigned: true });
      }
      continue;
    }
    if (frame.type === 'using_statement' || frame.type === 'fixed_statement') {
      const decl = frame.namedChildren.find((c) => c.type === 'variable_declaration');
      if (decl && next !== decl) recordVariableDeclaration(decl, false, vars);
      continue;
    }
    if (frame.type === 'catch_clause') {
      const catchDecl = frame.namedChildren.find((c) => c.type === 'catch_declaration');
      const typeNode = catchDecl?.childForFieldName('type');
      const varNode = catchDecl?.childForFieldName('name');
      if (varNode && typeNode) {
        vars.set(varNode.text, {
          type: normalizeLocalType(typeNode),
          writable: true,
          assigned: true,
        });
      }
      continue;
    }
    if (frame.type === 'block' || frame.type === 'switch_section') {
      for (const stmt of frame.namedChildren) {
        if (stmt.id === next.id) {
          if (stmt.type === 'local_declaration_statement') {
            const decl = stmt.namedChildren.find((c) => c.type === 'variable_declaration');
            if (decl) {
              recordVariableDeclaration(decl, isWritableLocalDeclaration(stmt), vars, true);
            }
          }
          break;
        }
        if (stmt.startIndex > next.startIndex) break;
        if (stmt.type === 'local_declaration_statement') {
          const decl = stmt.namedChildren.find((c) => c.type === 'variable_declaration');
          if (decl) recordVariableDeclaration(decl, isWritableLocalDeclaration(stmt), vars);
        } else {
          recordInlineOutDeclarations(stmt, vars);
          markUnconditionalAssignments(stmt, vars);
        }
      }
    }
  }
  return vars.get(name);
}

export function recordExtensionDeclaration(
  facts: FileFacts,
  nodes: Record<string, SyntaxNode>,
): void {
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
  if (named !== undefined) {
    facts.memberTypes[nodePosition(name)] = named;
    const decl = property.namedChildren.find((c) => c.type === 'variable_declaration');
    if (
      decl &&
      hasModifier(property, 'static') &&
      !hasModifier(property, 'const') &&
      !hasModifier(property, 'readonly')
    ) {
      facts.writableFields[nodePosition(name)] = true;
    }
  }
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
    if (expr?.type === 'identifier') {
      value.variable = expr.text;
      const local = resolveLexicalVariableAtCall(expr, expr.text);
      if (local) {
        value.type = local.type;
        value.writable = local.writable;
        value.assigned = local.assigned;
        value.localShadow = true;
      }
    }
    if (expr?.type === 'integer_literal') value.integer = expr.text;
    if (expr?.type === 'default_expression' && expr.text === 'default') value.type = 'default';
    return value;
  });
  if (
    values.some(
      (v) => v.name || v.mode || v.variable || v.integer || v.type === 'default',
    )
  ) {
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
  return !!restricted && !ownGet(restricted, position(ref.bindingRange));
}

export function signatureOf(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): ExtensionSignature | undefined {
  const facts = workspaces.get(scopes.scopeTree)?.files.get(def.filePath);
  return def.nameRange && ownGet(facts?.signatures, position(def.nameRange));
}

export function valueTypeOf(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): 'boxable' | 'ref' | undefined {
  if (!def.nameRange) return undefined;
  return ownGet(
    workspaces.get(scopes.scopeTree)?.files.get(def.filePath)?.valueTypes,
    position(def.nameRange),
  );
}

export function scalarMemberOf(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): ScalarMember | undefined {
  const facts = workspaces.get(scopes.scopeTree)?.files.get(def.filePath);
  return def.nameRange && ownGet(facts?.nonInvocable, position(def.nameRange));
}

export function memberTypeOf(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): string | undefined {
  const facts = workspaces.get(scopes.scopeTree)?.files.get(def.filePath);
  return def.nameRange && ownGet(facts?.memberTypes, position(def.nameRange));
}

export function fieldStorageOf(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): { type: string; writable: boolean } | undefined {
  const scalar = scalarMemberOf(def, scopes);
  if (scalar !== undefined) return scalar;
  if (!def.nameRange) return undefined;
  const facts = workspaces.get(scopes.scopeTree)?.files.get(def.filePath);
  const type = ownGet(facts?.memberTypes, position(def.nameRange));
  if (type === undefined) return undefined;
  return { type, writable: ownGet(facts?.writableFields, position(def.nameRange)) === true };
}

export function extensionArguments(
  scopes: ScopeResolutionIndexes,
  path: string,
  site: ReferenceSite,
): readonly ExtensionArgument[] | undefined {
  const file = workspaces.get(scopes.scopeTree)?.files.get(path);
  if (!file || !site.nameRange) return undefined;
  return ownGet(file.calls, position(site.nameRange)) ?? site.argumentTypes?.map((type) => ({ type }));
}
