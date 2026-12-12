import { makeScopeId } from 'gitnexus-shared';
import type {
  ParsedFile,
  Range,
  ReferenceSite,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findClassBindingInScope } from '../../scope-resolution/scope/walkers.js';
import { csharpMethodConfig } from '../../method-extractors/configs/csharp.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

import { captureInvocationFacts, type InvocationFacts } from './binding-facts.js';
import { createCsharpInvocationTypeNames } from './qualified-type-names.js';
import { canonicalName } from './identifiers.js';
import type { CsharpResolutionConfig } from './resolution-config.js';

export interface ExtensionArgument {
  type: string;
  name?: string;
  mode?: string;
  variable?: string;
  writable?: boolean;
  integer?: string;
  nonConstant?: boolean;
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
  nominal?: boolean;
  type: string;
  writable: boolean;
}
export interface ExtensionImport {
  path: string;
  staticClass?: boolean;
}

interface FileFacts {
  invocations: Record<string, InvocationFacts>;
  events: string[];
  calls: Record<string, ExtensionArgument[]>;
  typeArguments?: Record<string, string[]>;
  signatures: Record<string, ExtensionSignature>;
  nonInvocable: Record<string, ScalarMember>;
  integerDeclarations?: Record<string, Pick<ExtensionArgument, 'type' | 'integer' | 'nonConstant'>>;
  valueTypes: Record<string, 'boxable' | 'ref'>;
  restrictedParameters: Record<string, true | 'out-only' | 'readonly'>;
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
    invocations: {},
    events: [],
    calls: {},
    signatures: {},
    nonInvocable: {},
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

function signatureParameters(method: SyntaxNode): ExtensionParameter[] {
  const params = csharpMethodConfig.extractParameters?.(method) ?? [];
  return params.map((p) => ({
    type: p.rawType ?? '',
    name: p.name,
    mode: /^(ref|out|in)\s/u.exec(p.type ?? '')?.[1],
    optional: p.isOptional === true,
    variadic: p.isVariadic === true,
  }));
}

function extensionSignature(
  method: SyntaxNode,
  parameters: ExtensionParameter[] | undefined,
): ExtensionSignature | undefined {
  const receiver = method.childForFieldName('parameters')?.firstNamedChild;
  if (!receiver || !hasModifier(receiver, 'this')) return undefined;
  const owner = method.parent?.parent;
  if (owner?.type !== 'class_declaration' || !hasModifier(owner, 'static')) return undefined;
  if (
    !hasModifier(method, 'static') ||
    owner.namedChildren.some((c) => c.type === 'type_parameter_list')
  )
    return undefined;
  // The grammar puts a file-scoped namespace header and its types side by side
  // under the compilation unit. Block namespaces have a declaration list.
  const container = owner.parent;
  if (container?.type !== 'compilation_unit' && container?.parent?.type !== 'namespace_declaration')
    return undefined;
  if (!parameters?.[0]?.type) return undefined;
  return {
    privateMember: !hasModifier(method, 'public') && !hasModifier(method, 'internal'),
    fileLocal: hasModifier(owner, 'file'),
    byRefReceiver: hasModifier(receiver, 'ref'),
    constraints: method.namedChildren
      .filter((c) => c.type === 'type_parameter_constraints_clause')
      .map((c) => c.text.replace(/\s+/gu, '')),
    parameters,
  };
}

// A non-delegate field or property cannot be invoked. A mutable static field also
// provides unambiguous storage for a directly named ref/out argument.
function scalarMember(property: SyntaxNode): ScalarMember | undefined {
  const declaration = property.namedChildren.find((c) => c.type === 'variable_declaration');
  const type = (declaration ?? property).childForFieldName('type');
  if (!type || type.text === 'dynamic') return undefined;
  const nominal = type.type === 'identifier';
  if (!nominal && type.type !== 'predefined_type' && type.type !== 'array_type') return undefined;
  const writable =
    !!declaration &&
    hasModifier(property, 'static') &&
    !hasModifier(property, 'const') &&
    !hasModifier(property, 'readonly');
  return { type: type.text, writable, ...(nominal && { nominal }) };
}

const RESTRICTED_PARAMETER_MODIFIERS = new Set(['in', 'out', 'readonly']);

function recordParameterRestriction(facts: FileFacts, parameter: SyntaxNode | undefined): void {
  if (!parameter) return;
  const restriction = parameter.namedChildren.find(
    (child) => child.type === 'modifier' && RESTRICTED_PARAMETER_MODIFIERS.has(child.text),
  );
  if (restriction)
    facts.restrictedParameters[nodePosition(parameter)] =
      restriction.text === 'out' ? 'out-only' : 'readonly';
}

// Preserve the distinction between an unknown constant expression and mutable storage.
function recordDeclaredInteger(
  facts: FileFacts,
  declaration: SyntaxNode | undefined,
  name: SyntaxNode,
): void {
  if (!declaration) return;
  const variable = declaration.namedChildren.find((child) => child.type === 'variable_declaration');
  const type = (variable ?? declaration).childForFieldName('type')?.text;
  if (type !== 'int' && type !== 'long') return;
  facts.integerDeclarations ??= {};
  if (!hasModifier(declaration, 'const')) {
    facts.integerDeclarations[nodePosition(name)] = { type, nonConstant: true };
    return;
  }
  const initializer = name.parent?.lastNamedChild;
  if (initializer?.type !== 'integer_literal') return;
  const raw = initializer.text.replaceAll('_', '');
  // Accept only an unsuffixed, nonnegative literal in range for the declared type.
  if (!/^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|\d+)$/u.test(raw)) return;
  const n = BigInt(raw);
  if (n <= (type === 'int' ? 2147483647n : 9223372036854775807n))
    facts.integerDeclarations[nodePosition(name)] = { type, integer: n.toString() };
}

export function recordExtensionDeclaration(
  facts: FileFacts,
  nodes: Record<string, SyntaxNode>,
): void {
  recordParameterRestriction(facts, nodes['@type-binding.parameter']);
  const name = nodes['@declaration.name'];
  if (!name) return;
  recordDeclaredInteger(
    facts,
    nodes['@declaration.variable'] ?? nodes['@declaration.property'],
    name,
  );
  const invocation = captureInvocationFacts(nodes, signatureParameters);
  if (invocation) {
    facts.invocations[nodePosition(name)] = invocation;
    if (invocation.event) facts.events.push(name.text);
  }
  const method = nodes['@declaration.method'];
  if (method) {
    const signature = extensionSignature(method, invocation?.parameters);
    if (signature) facts.signatures[nodePosition(name)] = signature;
  }
  const value =
    nodes['@declaration.struct'] ?? nodes['@declaration.enum'] ?? nodes['@declaration.record'];
  if (
    value &&
    (value.type !== 'record_declaration' || value.children.some((c) => c.type === 'struct'))
  ) {
    // The grammar puts the ref keyword directly on a ref struct declaration.
    const byRefLike = value.children.some((child) => child.type === 'ref');
    facts.valueTypes[nodePosition(name)] = byRefLike ? 'ref' : 'boxable';
  }
  const property = nodes['@declaration.property'];
  const scalar = property && scalarMember(property);
  if (scalar !== undefined) facts.nonInvocable[nodePosition(name)] = scalar;
}

/** Null suppression and parentheses do not change an argument's static type.
 * Other postfix expressions, including increments, are not plain variables. */
function argumentVariable(expr: SyntaxNode | undefined): string | undefined {
  while (
    expr?.type === 'parenthesized_expression' ||
    (expr?.type === 'postfix_unary_expression' && expr.lastChild?.text === '!')
  ) {
    expr = expr.namedChildren.find((part) => part.type !== 'comment');
  }
  return expr?.type === 'identifier' ? expr.text : undefined;
}

export function recordExtensionCall(
  facts: FileFacts,
  name: SyntaxNode,
  args: readonly SyntaxNode[],
  types: readonly string[],
  expressions: readonly (SyntaxNode | undefined)[],
): void {
  const generic = name.parent;
  if (generic?.type === 'generic_name') {
    const list = generic.namedChildren.find((node) => node.type === 'type_argument_list');
    const argumentsList = list?.namedChildren.filter((node) => node.type !== 'comment') ?? [];
    facts.typeArguments ??= {};
    facts.typeArguments[nodePosition(name)] = argumentsList.map((node) => node.text);
  }
  if (!args.length) return;
  const values = args.map((arg, i) => {
    const expr = expressions[i];
    const label = arg.childForFieldName('name');
    const value: ExtensionArgument = { type: types[i] };
    if (expr?.type === 'array_creation_expression') {
      const array = expr.childForFieldName('type');
      if (array?.childForFieldName('rank')?.text === '[]') value.type = array.text;
    }
    if (label) value.name = canonicalName(label.text);
    const mode = arg.children.find((child) => ['ref', 'out', 'in'].includes(child.type));
    if (mode) value.mode = mode.type;
    const variable = argumentVariable(expr);
    if (variable) value.variable = variable;
    if (expr?.type === 'integer_literal') value.integer = expr.text;
    if (expr?.type === 'default_expression' && expr.text === 'default') value.type = 'default';
    return value;
  });
  if (values.some((v) => v.name || v.mode || v.variable || v.integer || v.type === 'default')) {
    facts.calls[nodePosition(name)] = values;
  }
}

interface ExtensionScope {
  names: () => ReturnType<typeof createCsharpInvocationTypeNames>;
  events: ReadonlySet<string>;
  files: ReadonlyMap<string, FileFacts>;
  tiers: Map<ScopeId, readonly (readonly ExtensionImport[])[]>;
}

// Scoped to one finalized workspace, including parse-cache replays.
const workspaces = new WeakMap<ScopeResolutionIndexes['scopeTree'], ExtensionScope>();

export function installExtensionFacts(
  scopes: ScopeResolutionIndexes,
  files: readonly ParsedFile[],
  config?: CsharpResolutionConfig,
): void {
  if (!scopes.scopeTree) return;
  const byFile = new Map<string, FileFacts>();
  for (const parsed of files) {
    const facts = parsed.captureSideChannel as FileFacts | undefined;
    if (facts?.calls && facts.signatures && facts.nonInvocable) byFile.set(parsed.filePath, facts);
  }
  const events = new Set([...byFile.values()].flatMap((facts) => facts.events ?? []));
  let names: ReturnType<typeof createCsharpInvocationTypeNames> | undefined;
  workspaces.set(scopes.scopeTree, {
    files: byFile,
    tiers: new Map(),
    events,
    names: () => {
      if (!names)
        names = createCsharpInvocationTypeNames(
          files.filter((file) => byFile.has(file.filePath)),
          config,
        );
      return names;
    },
  });
}

export function hasInvocationEvent(scopes: ScopeResolutionIndexes, name: string): boolean {
  return workspaces.get(scopes.scopeTree)?.events.has(name) === true;
}

export function invocationTypeNames(scopes: ScopeResolutionIndexes) {
  return workspaces.get(scopes.scopeTree)?.names();
}

export function invocationFacts(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): InvocationFacts | undefined {
  const facts = workspaces.get(scopes.scopeTree)?.files.get(def.filePath);
  return def.nameRange && facts?.invocations?.[position(def.nameRange)];
}

export function extensionLookupTiers(
  scopes: ScopeResolutionIndexes,
): ExtensionScope['tiers'] | undefined {
  return workspaces.get(scopes.scopeTree)?.tiers;
}

// Forwarding out storage as out does not read it before assignment.
export function writableParameter(
  ref: TypeRef | undefined,
  path: string,
  scopes: ScopeResolutionIndexes,
  mode = 'ref',
): boolean {
  if (ref?.source !== 'parameter-annotation' || !ref.bindingRange) return false;
  if (scopes.scopeTree.getScope(ref.declaredAtScope)?.filePath !== path) return false;
  const restricted = workspaces.get(scopes.scopeTree)?.files.get(path)?.restrictedParameters;
  if (!restricted) return false;
  const restriction = restricted[position(ref.bindingRange)];
  return !restriction || (restriction === 'out-only' && mode === 'out');
}

export function signatureOf(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): ExtensionSignature | undefined {
  const facts = workspaces.get(scopes.scopeTree)?.files.get(def.filePath);
  return def.nameRange && facts?.signatures[position(def.nameRange)];
}

export function declaredInteger(def: SymbolDefinition, scopes: ScopeResolutionIndexes) {
  const file = workspaces.get(scopes.scopeTree)?.files.get(def.filePath);
  return def.nameRange && file?.integerDeclarations?.[position(def.nameRange)];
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
  const member = def.nameRange && facts?.nonInvocable[position(def.nameRange)];
  if (!member?.nominal) return member;
  const owner = def.ownerId ? scopes.defs.get(def.ownerId) : undefined;
  if (!owner?.declarationRange) return undefined;
  const scope = makeScopeId({
    filePath: owner.filePath,
    range: owner.declarationRange,
    kind: 'Class',
  });
  // An unresolved name may denote a delegate. Require a type visible where the
  // field was declared, even if a different namespace contains a unique match.
  const namespaces = scopes.scopeTree
    .getAncestors(scope)
    .map((parent) => scopes.accessibleNamespacesByScope.get(parent))
    .find((visible) => visible !== undefined);
  const visible = new Set(namespaces);
  visible.add(owner.namespacePrefix ?? '');
  const type = findClassBindingInScope(scope, member.type, scopes, undefined, {
    uniqueQualifiedNameFallback: false,
    classCandidateFilter: (candidate) => visible.has(candidate.namespacePrefix ?? ''),
  });
  return type ? member : undefined;
}

export function invocationTypeArguments(
  scopes: ScopeResolutionIndexes,
  site: ReferenceSite,
): readonly string[] | undefined {
  const path = scopes.scopeTree.getScope(site.inScope)?.filePath;
  if (!path || !site.nameRange) return undefined;
  return workspaces.get(scopes.scopeTree)?.files.get(path)?.typeArguments?.[
    position(site.nameRange)
  ];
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
