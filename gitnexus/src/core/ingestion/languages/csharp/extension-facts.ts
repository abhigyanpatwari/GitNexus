import { makeScopeId } from 'gitnexus-shared';
import type {
  ParsedFile,
  Range,
  ReferenceSite,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type { ExplicitInvocationFacts } from './explicit-invocations.js';
import { constantIntegerValue, publicMember, type ArgumentFacts } from './argument-evidence.js';
import { collectModifierTexts } from '../../field-extractors/configs/helpers.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { findClassBindingInScope } from '../../scope-resolution/scope/walkers.js';
import { csharpMethodConfig } from '../../method-extractors/configs/csharp.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

import {
  captureInvocationFacts,
  csharpMethodConstraints,
  type InvocationFacts,
} from './binding-facts.js';
import { createCsharpInvocationTypeNames } from './qualified-type-names.js';
import { csharpPassingMode } from './heritage-type-shape.js';
import {
  canonicalName,
  isCsharpNativeInteger,
  isCsharpReservedTypeKeyword,
} from './identifiers.js';
import type { CsharpResolutionConfig } from './resolution-config.js';

import { expressionEvidence, type ExpressionEvidence } from './expression-evidence.js';

export interface ExtensionArgument {
  evidence?: ExpressionEvidence;
  type: string;
  name?: string;
  mode?: string;
  variable?: string;
  storage?: ReferenceStorage;
  integer?: string;
  nonConstant?: boolean;
}

export type ReferenceStorage = 'writable' | 'readonly' | 'out-only' | 'invalid' | 'unknown';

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
  storage?: ReferenceStorage;
  /** Older cached files proved only mutable static fields. */
  writable?: boolean;
}
export interface ExtensionImport {
  path: string;
  staticClass?: boolean;
}

interface FileFacts extends ExplicitInvocationFacts {
  lambdaInputs?: Record<string, { delegate: string; parameters: string[] }>;
  members: ArgumentFacts;
  invocations: Record<string, InvocationFacts>;
  events: string[];
  calls: Record<string, ExtensionArgument[]>;
  typeArguments?: Record<string, string[]>;
  signatures: Record<string, ExtensionSignature>;
  nonInvocable: Record<string, ScalarMember>;
  integerDeclarations?: Record<string, Pick<ExtensionArgument, 'type' | 'integer' | 'nonConstant'>>;
  valueTypes: Record<string, 'boxable' | 'ref'>;
  restrictedParameters: Record<string, 'readonly' | 'out-only' | true>;
  writableLocals?: Record<string, true>;
  privateMethods: Record<string, true>;
  /** An instance constructor supplies this in its body, after the base or this initializer. */
  constructorBodies?: Record<string, Pick<Range, 'startLine' | 'startCol'>>;
  methodAccess?: Record<string, { isPublic: boolean; isStatic: boolean }>;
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
    members: { calls: {}, declarations: {} },
    invocations: {},
    events: [],
    calls: {},
    signatures: {},
    nonInvocable: {},
    valueTypes: {},
    restrictedParameters: {},
    privateMethods: {},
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
  return params.map((p) => {
    const { spelling, mode } = csharpPassingMode(p.rawType ?? '');
    return {
      type: spelling,
      name: p.name,
      mode,
      optional: p.isOptional === true,
      variadic: p.isVariadic === true,
    };
  });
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
    byRefReceiver: parameters[0].mode === 'ref',
    constraints: csharpMethodConstraints(method),
    parameters,
  };
}

// A non-delegate field or property cannot be invoked. A mutable static field also
// provides unambiguous storage for a directly named ref/out argument.
function scalarMember(property: SyntaxNode): ScalarMember | undefined {
  const declaration = property.namedChildren.find((c) => c.type === 'variable_declaration');
  const type = (declaration ?? property).childForFieldName('type');
  if (!type || type.text === 'dynamic') return undefined;
  const nominal = type.type === 'identifier' || type.type === 'qualified_name';
  if (!nominal && type.type !== 'predefined_type' && type.type !== 'array_type') return undefined;
  let storage: ReferenceStorage | undefined;
  if (!declaration || hasModifier(property, 'const')) storage = 'invalid';
  else if (hasModifier(property, 'static')) {
    storage = hasModifier(property, 'readonly') ? 'readonly' : 'writable';
  }
  return { type: type.text, storage, ...(nominal && { nominal }) };
}

function recordMethod(facts: FileFacts, method: SyntaxNode, name: SyntaxNode): void {
  const key = nodePosition(name);
  // An unmodified interface member is public. Class and struct members default to private.
  const canBePrivate =
    method.parent?.parent?.type !== 'interface_declaration' || hasModifier(method, 'private');
  if (canBePrivate && csharpMethodConfig.extractVisibility(method) === 'private') {
    facts.privateMethods[key] = true;
  }
  facts.methodAccess ??= {};
  const modifiers = collectModifierTexts(method);
  facts.methodAccess[key] = {
    isPublic: publicMember(method, modifiers),
    isStatic: modifiers.has('static'),
  };
  const signature = extensionSignature(method, facts.invocations[key]?.parameters);
  if (signature) facts.signatures[key] = signature;
}

function recordBindingStorage(facts: FileFacts, nodes: Record<string, SyntaxNode>): void {
  recordParameterRestriction(facts, nodes['@type-binding.parameter']);
  const local =
    nodes['@type-binding.annotation'] ??
    nodes['@type-binding.constructor'] ??
    nodes['@type-binding.alias'];
  const localName = nodes['@type-binding.name'];
  if (local?.type === 'local_declaration_statement' && localName) {
    const type = localName.parent?.parent?.childForFieldName('type');
    const last = localName.parent?.lastNamedChild;
    if (last && last.id !== localName.id && type && localStorage(type) === 'writable') {
      facts.writableLocals ??= {};
      facts.writableLocals[nodePosition(local) + ':' + localName.text] = true;
    }
  }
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
  const integer = constantIntegerValue(type, name.parent?.lastNamedChild);
  if (integer !== undefined) facts.integerDeclarations[nodePosition(name)] = { type, integer };
}

export function recordExtensionDeclaration(
  facts: FileFacts,
  nodes: Record<string, SyntaxNode>,
): void {
  recordBindingStorage(facts, nodes);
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
  if (method) recordMethod(facts, method, name);
  const ctor = nodes['@declaration.constructor'];
  const body = ctor?.childForFieldName('body');
  if (body && !hasModifier(ctor, 'static')) {
    facts.constructorBodies ??= {};
    facts.constructorBodies[nodePosition(name)] = {
      startLine: body.startPosition.row + 1,
      startCol: body.startPosition.column,
    };
  }
  const local = nodes['@declaration.function'];
  if (local?.type === 'local_function_statement') {
    facts.methodAccess ??= {};
    facts.methodAccess[nodePosition(name)] = {
      isPublic: false,
      isStatic: hasModifier(local, 'static'),
    };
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
function argumentVariable(expr: SyntaxNode | undefined): SyntaxNode | undefined {
  while (
    expr?.type === 'parenthesized_expression' ||
    (expr?.type === 'postfix_unary_expression' && expr.lastChild?.text === '!')
  ) {
    expr = expr.namedChildren.find((part) => part.type !== 'comment');
  }
  return expr?.type === 'identifier' ? expr : undefined;
}

/** A using declaration or ref readonly alias permits an explicit in argument. */
export function localStorage(type: SyntaxNode): ReferenceStorage {
  const declaration = type.parent?.parent;
  if (!declaration) return 'unknown';
  if (hasModifier(declaration, 'const')) return 'invalid';
  if (
    declaration.children.some((c) => c.type === 'using') ||
    (type.type === 'ref_type' && type.children.some((c) => c.type === 'readonly'))
  )
    return 'readonly';
  return 'writable';
}

type LocalArgumentLookup = (
  expr: SyntaxNode,
) => Pick<ExtensionArgument, 'type' | 'storage' | 'integer'> | undefined;

function applyLocalArgument(
  value: ExtensionArgument,
  expr: SyntaxNode,
  lookup: LocalArgumentLookup,
): void {
  value.variable = expr.text;
  if (!value.mode && value.type && value.type !== 'int' && value.type !== 'long') return;
  const local = lookup(expr);
  if (value.mode) {
    Object.assign(value, local);
    return;
  }
  if (local?.type.endsWith('?') && isCsharpNativeInteger(local.type.slice(0, -1))) {
    value.evidence = { type: local.type };
    return;
  }
  if (!local?.type || (local.storage !== 'invalid' && local.storage !== 'readonly')) return;
  value.evidence = { type: local.type, integer: local.integer };
  if (local.integer) {
    value.type = local.type;
    value.integer = local.integer;
  }
}

/** `out int fresh` and `out var fresh` declare new writable storage. A written
 * predefined type must equal the parameter's; `var` takes the parameter's type. */
function applyOutDeclaration(value: ExtensionArgument, expr: SyntaxNode): void {
  const type = expr.childForFieldName('type');
  const name = expr.childForFieldName('name');
  if (!type || !name) return;
  value.variable = name.text;
  value.storage = 'writable';
  if (type.type === 'implicit_type') value.type = 'var';
  else if (type.type === 'predefined_type') value.type = type.text;
}

function expressionArgument(expr: SyntaxNode, value: ExtensionArgument): void {
  const evidence = expressionEvidence(expr);
  value.evidence = evidence;
  if (!evidence?.type) return;
  if (expr.type === 'array_creation_expression') value.type = evidence.type;
  // A reserved cast target needs no lexical lookup. Contextual names such as
  // nint still require the declaration-site check in ordinary argument binding.
  if (
    expr.type === 'cast_expression' &&
    evidence.integer !== undefined &&
    isCsharpReservedTypeKeyword(evidence.type)
  ) {
    value.type = evidence.type;
    value.integer = evidence.integer;
  }
}

/** Integer constant text for overload ranking. Bare literals keep their
 * spelling; unary minus/plus fold through `expressionEvidence` so `-200`
 * can rule out `byte`/`sbyte`/`short` the same way `1000` already does. */
function callArgumentInteger(expr: SyntaxNode | undefined): string | undefined {
  let node = expr;
  while (node?.type === 'parenthesized_expression') {
    node = node.namedChildren.find((child) => !child.isExtra);
  }
  if (!node) return undefined;
  if (node.type === 'integer_literal') return node.text;
  if (node.type === 'prefix_unary_expression') return expressionEvidence(node)?.integer;
  return undefined;
}

export function recordExtensionCall(
  facts: FileFacts,
  name: SyntaxNode,
  args: readonly SyntaxNode[],
  types: readonly string[],
  expressions: readonly (SyntaxNode | undefined)[],
  typeOf: (expr: SyntaxNode) => string,
  localReference: LocalArgumentLookup,
): void {
  const generic = name.parent;
  if (generic?.type === 'generic_name') {
    const list = generic.namedChildren.find((node) => node.type === 'type_argument_list');
    const argumentsList = list?.namedChildren.filter((node) => node.type !== 'comment') ?? [];
    facts.typeArguments ??= {};
    facts.typeArguments[nodePosition(name)] = argumentsList.map((node) => node.text);
  }
  if (!args.length) return;
  const named = args.some((arg) => arg.childForFieldName('name'));
  const values = args.map((arg, i) => {
    const expr = expressions[i];
    const label = arg.childForFieldName('name');
    const value: ExtensionArgument = { type: named && expr ? typeOf(expr) : types[i] };
    if (!value.type && expr) expressionArgument(expr, value);
    if (label) value.name = canonicalName(label.text);
    const mode = arg.children.find((child) => ['ref', 'out', 'in'].includes(child.type));
    if (mode) value.mode = mode.type;
    const variable = argumentVariable(expr);
    if (variable) applyLocalArgument(value, variable, localReference);
    if (expr?.type === 'declaration_expression' && mode?.type === 'out')
      applyOutDeclaration(value, expr);
    const integer = callArgumentInteger(expr);
    if (integer !== undefined) value.integer = integer;
    if (expr?.type === 'default_expression' && expr.text === 'default') value.type = 'default';
    return value;
  });
  if (
    values.some(
      (v) => v.evidence || v.name || v.mode || v.variable || v.integer || v.type === 'default',
    )
  ) {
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
  // The pipeline releases its ParsedFile array when scopes spill. Read scopes by
  // ID through the same tree before and after the spill, without pinning its payloads.
  const nameFiles: ParsedFile[] = files
    .filter((file) => byFile.has(file.filePath))
    .map((file) => {
      const ids = file.scopes.map((scope) => scope.id);
      return {
        filePath: file.filePath,
        moduleScope: file.moduleScope,
        parsedImports: file.parsedImports,
        localDefs: file.localDefs,
        referenceSites: file.referenceSites.filter((site) => site.kind === 'inherits'),
        get scopes() {
          return ids.flatMap((id) => scopes.scopeTree.getScope(id) ?? []);
        },
      };
    });
  const events = new Set([...byFile.values()].flatMap((facts) => facts.events ?? []));
  let names: ReturnType<typeof createCsharpInvocationTypeNames> | undefined;
  workspaces.set(scopes.scopeTree, {
    files: byFile,
    tiers: new Map(),
    events,
    names: () => {
      if (!names) names = createCsharpInvocationTypeNames(nameFiles, config);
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

/** An instance constructor or an abstract declaration on any part can
 * invalidate the implicit construction inferred from another part. */
export function hasImplicitConstruction(
  owner: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): boolean {
  const local = invocationFacts(owner, scopes);
  if (!local?.implicitDefaultConstructor) return false;
  if (!local.partial) return true;
  const parts = invocationTypeNames(scopes)?.parts(owner);
  if (!parts?.some((part) => part.nodeId === owner.nodeId)) return false;
  return parts.every((part) => {
    const facts = invocationFacts(part, scopes);
    return (
      part.type === owner.type &&
      facts?.partial === true &&
      facts.implicitDefaultConstructor === true
    );
  });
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

export function bindingStorage(
  ref: TypeRef | undefined,
  name: string,
  path: string,
  scopes: ScopeResolutionIndexes,
  at?: Range,
): ReferenceStorage | undefined {
  if (writableParameter(ref, path, scopes)) return 'writable';
  if (!ref?.bindingRange || scopes.scopeTree.getScope(ref.declaredAtScope)?.filePath !== path)
    return undefined;
  const facts = workspaces.get(scopes.scopeTree)?.files.get(path);
  const key = position(ref.bindingRange);
  if (ref.source === 'parameter-annotation') {
    const restricted = facts?.restrictedParameters?.[key];
    return restricted === true ? undefined : restricted;
  }
  if (
    !at ||
    at.startLine < ref.bindingRange.endLine ||
    (at.startLine === ref.bindingRange.endLine && at.startCol < ref.bindingRange.endCol)
  )
    return undefined;
  return facts?.writableLocals?.[key + ':' + name] ? 'writable' : undefined;
}

export function signatureOf(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): ExtensionSignature | undefined {
  const facts = workspaces.get(scopes.scopeTree)?.files.get(def.filePath);
  return def.nameRange && facts?.signatures[position(def.nameRange)];
}

export function hasEnclosingInstance(site: ReferenceSite, scopes: ScopeResolutionIndexes): boolean {
  const tree = scopes.scopeTree;
  for (const id of [site.inScope, ...tree.getAncestors(site.inScope)]) {
    const scope = tree.getScope(id);
    if (scope?.kind === 'Class') return false;
    if (scope?.kind !== 'Function') continue;
    const callable = scope.ownedDefs.find(
      (def) => def.type === 'Method' || def.type === 'Function' || def.type === 'Constructor',
    );
    if (callable?.type === 'Constructor') {
      const file = workspaces.get(tree)?.files.get(callable.filePath);
      const body = callable.nameRange && file?.constructorBodies?.[position(callable.nameRange)];
      return (
        !!body &&
        (site.atRange.startLine > body.startLine ||
          (site.atRange.startLine === body.startLine && site.atRange.startCol >= body.startCol))
      );
    }
    if (!callable || methodAccessOf(callable, scopes)?.isStatic !== false) return false;
    if (callable.type === 'Method') return true;
    // A non-static local function inherits the instance availability of its enclosing callable.
  }
  return false;
}

export function methodAccessOf(def: SymbolDefinition, scopes: ScopeResolutionIndexes) {
  const facts = workspaces.get(scopes.scopeTree)?.files.get(def.filePath);
  return def.nameRange && facts?.methodAccess?.[position(def.nameRange)];
}

export function isPrivateInstanceCandidate(
  def: SymbolDefinition,
  scopes: ScopeResolutionIndexes,
): boolean {
  const facts = workspaces.get(scopes.scopeTree)?.files.get(def.filePath);
  return !!def.nameRange && facts?.privateMethods?.[position(def.nameRange)] === true;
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
  // Resolve with arity before simple-name lookup. A delegate and a generic
  // class can share their short name in the same namespace.
  const declarations = invocationTypeNames(scopes)?.lookup(owner, member.type);
  if (declarations?.length)
    return declarations.some((decl) => decl.type === 'Delegate') ? undefined : member;
  if (member.type.includes('.')) return undefined;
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

export function recordedCallArguments(
  file: FileFacts | undefined,
  site: ReferenceSite,
): readonly ExtensionArgument[] | undefined {
  return site.nameRange && file?.calls[position(site.nameRange)];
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
  const recorded = recordedCallArguments(file, site);
  const args: readonly ExtensionArgument[] | undefined =
    recorded ?? site.argumentTypes?.map((type) => ({ type }));
  return args?.map((arg, i) => {
    const inferred = site.argumentTypes?.[i];
    const type = arg.type || inferred || '';
    // A cross-file const field acquires its value when member binding finishes.
    const shape = site.argumentTypeClasses?.[i];
    if (
      arg.integer === undefined &&
      shape?.cv === 'const' &&
      shape.base === type &&
      'integer' in shape &&
      typeof shape.integer === 'string'
    ) {
      return { ...arg, type, integer: shape.integer };
    }
    return type === arg.type ? arg : { ...arg, type };
  });
}
