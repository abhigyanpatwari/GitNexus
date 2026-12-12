/**
 * `emitScopeCaptures` for C#.
 *
 * Drives the C# scope query against tree-sitter-c-sharp and groups raw
 * matches into `CaptureMatch[]` for the central extractor. It decomposes
 * using directives and adds receiver, arity and argument-type captures.
 * The provider collects extension declaration and call facts after each
 * file so they travel with its ParsedFile through workers and the parse cache.
 */

import type { Capture, CaptureMatch } from 'gitnexus-shared';
import {
  nodeIfType,
  nodeToCapture,
  syntheticCapture,
  walkNamedTree,
} from '../../utils/ast-helpers.js';
import { splitUsingDirective } from './import-decomposer.js';
import {
  captureMemberType,
  constantIntegerValue,
  positionKey,
  type ArgumentValue,
} from './argument-evidence.js';
import { extractSimpleTypeName } from '../../type-extractors/shared.js';
import { renderCsharpHeritageType } from './heritage-type-shape.js';
import { canonicalName, isCsharpReservedTypeKeyword } from './identifiers.js';
import { csharpNullableConstraints } from './nullable-heritage.js';
import {
  beginExtensionFacts,
  localStorage,
  recordExtensionCall,
  recordExtensionDeclaration,
  type ExtensionArgument,
} from './extension-facts.js';
import { computeCsharpArityMetadata } from './arity-metadata.js';
import { synthesizeCsharpReceiverBinding } from './receiver-binding.js';
import { captureExplicitInvocation, type ExplicitInvocationFacts } from './explicit-invocations.js';
import { recoverNativeTypeParameters } from './generic-parameter-recovery.js';
import { getCsharpParser, getCsharpScopeQuery } from './query.js';
import { recordCacheHit, recordCacheMiss } from './cache-stats.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { synthesizeCallableFlowCaptures } from '../../utils/callable-flow-captures.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';

/** Declaration anchors that carry function-like arity metadata. */
const FUNCTION_DECL_TAGS = [
  '@declaration.method',
  '@declaration.constructor',
  '@declaration.function',
] as const;

/** tree-sitter-c-sharp node types that the method extractor accepts. */
const FUNCTION_NODE_TYPES = [
  'method_declaration',
  'constructor_declaration',
  'destructor_declaration',
  'operator_declaration',
  'conversion_operator_declaration',
  'local_function_statement',
] as const;

const CSHARP_CALLABLE_CAPTURE_OPTIONS = {
  functionNodeTypes: new Set([
    ...FUNCTION_NODE_TYPES,
    'lambda_expression',
    'anonymous_method_expression',
  ]),
  callNodeTypes: new Set(['invocation_expression']),
  parameterListNodeTypes: new Set(['parameter_list', 'argument_list']),
  parameterNodeTypes: new Set(['parameter']),
  bindingNodeTypes: new Set(['variable_declarator']),
  assignmentNodeTypes: new Set(['assignment_expression']),
  identifierNodeTypes: new Set(['identifier', 'generic_name']),
  callableProtocolMethods: new Set(['Invoke']),
  extractAssignment: (node: SyntaxNode) => {
    if (node.type !== 'variable_declarator') return undefined;
    const destination = node.childForFieldName('name');
    const source = node.lastNamedChild;
    if (destination === null || source === null || source.id === destination.id) return undefined;
    return { destination, source };
  },
} as const;

function shouldEmitReadMember(memberNode: SyntaxNode): boolean {
  const parent = memberNode.parent;
  if (parent === null) return true;

  switch (parent.type) {
    case 'invocation_expression':
      return parent.childForFieldName('function')?.id !== memberNode.id;
    case 'assignment_expression':
      return parent.childForFieldName('left')?.id !== memberNode.id;
    default:
      return true;
  }
}

export function emitCsharpScopeCaptures(
  sourceText: string,
  filePath: string,
  cachedTree?: unknown,
): readonly CaptureMatch[] {
  // Reuse a pre-parsed Tree when the caller passes one via `cachedTree`; a
  // miss re-parses. (The cache is currently always empty — its only producer,
  // the sequential parser, was removed — so this re-parses in practice.) The
  // cachedTree parameter is typed `unknown` at the LanguageProvider contract
  // layer; cast here at the use site.
  let tree = cachedTree as ReturnType<ReturnType<typeof getCsharpParser>['parse']> | undefined;
  if (tree === undefined) {
    tree = parseSourceSafe(getCsharpParser(), sourceText, undefined, {
      bufferSize: getTreeSitterBufferSize(sourceText),
    });
    recordCacheMiss();
  } else {
    recordCacheHit();
  }

  tree = recoverNativeTypeParameters(tree, sourceText);
  const extensionFacts = beginExtensionFacts(filePath);
  const rawMatches = getCsharpScopeQuery().matches(tree.rootNode);
  const out: CaptureMatch[] = [];

  for (const m of rawMatches) {
    // Group captures by their tag name. Tree-sitter strips the leading
    // `@`; we put it back so the central extractor's prefix lookups
    // (`@scope.`, `@declaration.`, …) work.
    const grouped: Record<string, Capture> = {};
    // Parallel tag -> captured SyntaxNode map: the query hands us each matched
    // node as c.node, so anchors resolve via a type-guarded lookup (nodeIfType)
    // instead of re-deriving them with findNodeAtRange(tree.rootNode, ...) per
    // match — the O(matches x rootChildren) root-walk fixed for go #1915 /
    // python #1918, mirrored here.
    const nodeMap: Record<string, SyntaxNode> = {};
    for (const c of m.captures) {
      const tag = '@' + c.name;
      grouped[tag] = nodeToCapture(tag, c.node);
      nodeMap[tag] = c.node;
    }
    recordExtensionDeclaration(extensionFacts, nodeMap);
    const member = nodeMap['@declaration.method'] ?? nodeMap['@declaration.property'];
    const memberName = grouped['@declaration.name'];
    if (member && memberName) captureMemberType(extensionFacts.members, memberName.range, member);
    if (Object.keys(grouped).length === 0) continue;
    extendFileNamespace(grouped, nodeMap, tree.rootNode);
    appendCsharpMatch(out, grouped, nodeMap, extensionFacts);
  }

  out.push(...synthesizeGenericTypeArgumentReferences(tree.rootNode, extensionFacts));
  out.push(...synthesizeCsharpInheritanceReferences(tree.rootNode));
  out.push(...synthesizeCsharpConstructorInitializerReferences(tree.rootNode));
  out.push(...synthesizeCallableFlowCaptures(tree.rootNode, CSHARP_CALLABLE_CAPTURE_OPTIONS));

  return out;
}

type CaptureGroup = Record<string, Capture>;
type CaptureNodes = Record<string, SyntaxNode>;

// The grammar stops a file-scoped namespace at its semicolon, but everything
// that follows it in the compilation unit belongs to the same lexical scope.
function extendFileNamespace(group: CaptureGroup, nodes: CaptureNodes, root: SyntaxNode): void {
  const namespace = group['@scope.namespace'];
  if (!namespace || nodes['@scope.namespace']?.type !== 'file_scoped_namespace_declaration') return;
  group['@scope.namespace'] = {
    ...namespace,
    range: {
      ...namespace.range,
      endLine: root.endPosition.row + 1,
      endCol: root.endPosition.column,
    },
  };
}

function appendWithReceiver(out: CaptureMatch[], group: CaptureGroup, nodes: CaptureNodes): void {
  synthesizeReceiverChainCapture(group, nodes['@reference.receiver']);
  out.push(group);
}

// The source list names the parameters. A separate clause supplies each
// constraint. Keep only a single, simple nominal bound per parameter.
function captureScopeBounds(group: CaptureGroup, owner: SyntaxNode | undefined): void {
  if (!owner) return;
  const list = owner.namedChildren.find((node) => node.type === 'type_parameter_list');
  if (!list) return;
  const bounds = new Map<string, string>();
  for (const child of owner.namedChildren) {
    if (child.type !== 'type_parameter_constraints_clause' || child.hasError) continue;
    const parts = child.namedChildren.filter((node) => node.type !== 'comment');
    const bound = parts[1]?.childForFieldName('type');
    if (parts.length === 2 && parts[0].type === 'identifier' && bound?.type === 'identifier')
      bounds.set(parts[0].text, bound.text);
  }
  if (!bounds.size) return;
  const parameters = list.namedChildren.filter((node) => node.type === 'type_parameter');
  const entries = parameters.map((node) => {
    const name = node.childForFieldName('name')?.text ?? node.text;
    const bound = bounds.get(name);
    return bound ? `${name}: ${bound}` : name;
  });
  group['@scope.type-parameters'] = syntheticCapture(
    '@scope.type-parameters',
    list,
    `<${entries.join(', ')}>`,
  );
}

function appendCsharpMatch(
  out: CaptureMatch[],
  group: CaptureGroup,
  nodes: CaptureNodes,
  facts: ReturnType<typeof beginExtensionFacts>,
): void {
  if (group['@import.statement']) {
    const statement = nodeIfType(nodes['@import.statement'], 'using_directive');
    const decomposed = statement && splitUsingDirective(statement);
    if (decomposed) out.push(decomposed);
    else appendWithReceiver(out, group, nodes);
    return;
  }
  if (group['@reference.read.member']) {
    const member = nodeIfType(nodes['@reference.read.member'], 'member_access_expression');
    if (!member || !shouldEmitReadMember(member)) return;
  }
  captureScopeBounds(group, nodes['@scope.function'] ?? nodes['@scope.class']);
  if (group['@scope.function']) {
    appendWithReceiver(out, group, nodes);
    const fn = nodeIfType(nodes['@scope.function'], ...FUNCTION_NODE_TYPES);
    if (fn) out.push(...synthesizeCsharpReceiverBinding(fn));
    return;
  }
  captureDeclarationMetadata(group, nodes);
  captureQualifiedConstructor(group, nodes);
  captureCallArguments(group, nodes, facts);
  appendWithReceiver(out, group, nodes);
  const declaration = nodes['@declaration.class'] ?? nodes['@declaration.record'];
  if (!declaration) return;
  const owner = nodeIfType(declaration, 'class_declaration', 'record_declaration');
  const primary = owner && synthesizePrimaryConstructor(owner);
  if (primary) out.push(primary);
}

function captureDeclarationMetadata(group: CaptureGroup, nodes: CaptureNodes): void {
  const formals = nodes['@declaration.type-parameters'];
  if (formals?.parent && !group['@declaration.method']) {
    const constraints = csharpNullableConstraints(formals.parent);
    if (constraints)
      group['@declaration.template-constraints'] = syntheticCapture(
        '@declaration.template-constraints',
        formals,
        JSON.stringify(constraints),
      );
  }
  const tag = FUNCTION_DECL_TAGS.find((t) => group[t] !== undefined);
  const fn = tag && nodeIfType(nodes[tag], ...FUNCTION_NODE_TYPES);
  if (!fn) return;
  const arity = computeCsharpArityMetadata(fn);
  if (arity.parameterCount !== undefined)
    group['@declaration.parameter-count'] = syntheticCapture(
      '@declaration.parameter-count',
      fn,
      String(arity.parameterCount),
    );
  if (arity.requiredParameterCount !== undefined)
    group['@declaration.required-parameter-count'] = syntheticCapture(
      '@declaration.required-parameter-count',
      fn,
      String(arity.requiredParameterCount),
    );
  if (arity.declaredParameterTypes)
    group['@declaration.declared-parameter-types'] = syntheticCapture(
      '@declaration.declared-parameter-types',
      fn,
      JSON.stringify(arity.declaredParameterTypes),
    );
  if (arity.parameterTypes !== undefined)
    group['@declaration.parameter-types'] = syntheticCapture(
      '@declaration.parameter-types',
      fn,
      JSON.stringify(arity.parameterTypes),
    );
}

// Qualified constructor patterns capture the written type but omit the bare
// name that the shared lookup needs, including for a generic or global:: tail.
function captureQualifiedConstructor(group: CaptureGroup, nodes: CaptureNodes): void {
  const qualified = nodes['@reference.call.constructor.qualified'];
  if (!qualified || group['@reference.name']) return;
  const name = terminalTypeNameNode(qualified);
  if (!name) return;
  group['@reference.name'] = nodeToCapture('@reference.name', name);
  const spelling = qualified.text.trim();
  if (spelling && spelling !== name.text)
    group['@reference.qualified-name'] = syntheticCapture(
      '@reference.qualified-name',
      qualified,
      spelling,
    );
}

/**
 * Synthesize `@reference.call.constructor` captures for C# constructor
 * initializers — `: base(...)` and `: this(...)` (F38 analog of Java #1928).
 * tree-sitter-c-sharp models these as `constructor_initializer` nodes the scope
 * query never matched, so the chained-constructor CALLS edges (derived ctor →
 * base ctor; ctor → sibling overload) were silently dropped.
 *
 * The initializer carries no constructor name (the `base`/`this` child is a bare
 * keyword token), so the target is resolved structurally:
 *   - `this(...)` → the enclosing type's own simple name.
 *   - `base(...)` → the enclosing class/record's base type, reduced to its bare
 *     simple name via `terminalTypeNameNode`. C# requires the base class first in
 *     a mixed list (`class C : Base, IFoo`); interface-only lists (`class C : IFoo`)
 *     imply implicit `System.Object`. A capture only records the written name.
 *     The resolver excludes interfaces from constructor targets once it can
 *     inspect declarations across files.
 * Arity is attached for overload disambiguation, mirroring `new X(...)`.
 */
function synthesizeCsharpConstructorInitializerReferences(root: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  walkNamedTree(root, (node) => {
    if (node.type !== 'constructor_initializer') return;

    const targetNameNode = initializerTarget(node);
    if (targetNameNode === null) return;

    const argList = findNamedChild(node, 'argument_list');
    const arity =
      argList === null
        ? 0
        : argList.namedChildren.filter((c) => c !== null && c.type === 'argument').length;

    out.push({
      '@reference.call.constructor': nodeToCapture('@reference.call.constructor', node),
      '@reference.name': nodeToCapture('@reference.name', targetNameNode),
      '@reference.arity': syntheticCapture('@reference.arity', node, String(arity)),
    });
  });
  return out;
}

/** A this-initializer targets the enclosing type. A base-initializer uses
 * the first non-keyword base name. Resolution filters interface-only lists. */
function initializerTarget(node: SyntaxNode): SyntaxNode | null {
  const type = findEnclosingTypeDeclaration(node);
  if (type === null) return null;
  for (let i = 0; i < node.childCount; i++) {
    const keyword = node.child(i)?.type;
    if (keyword === 'this') return type.childForFieldName('name');
    if (keyword === 'base') return initializerBaseName(type);
  }
  return null;
}

function initializerBaseName(type: SyntaxNode): SyntaxNode | null {
  const bases = findNamedChild(type, 'base_list');
  for (const base of bases?.namedChildren ?? []) {
    const name = base && terminalTypeNameNode(base);
    if (name && !isCsharpReservedTypeKeyword(name.text)) return name;
  }
  return null;
}

function findEnclosingTypeDeclaration(node: SyntaxNode): SyntaxNode | null {
  let cur: SyntaxNode | null = node.parent;
  while (cur !== null) {
    if (
      cur.type === 'class_declaration' ||
      cur.type === 'struct_declaration' ||
      cur.type === 'record_declaration'
    ) {
      return cur;
    }
    cur = cur.parent;
  }
  return null;
}

/**
 * Synthesize `@reference.inherits` captures from C# base lists so the
 * registry-primary scope-resolution path emits EXTENDS / IMPLEMENTS edges
 * (mirrors C++ `emitCppInheritanceCaptures`). Without this, C# inheritance
 * edges came only from the legacy heritage-capture leg (removed in #942),
 * which is dropped for registry-primary languages in the worker pipeline
 * (issue #1951).
 *
 * Scope covers every `base_list`-bearing declaration the legacy heritage
 * leg matched: `class_declaration`, `interface_declaration`,
 * `record_declaration`, and `struct_declaration`. Records and structs were
 * dropped before (#1951): a `record R(...) : Base(args), IFoo` or
 * `struct S : IFoo, ns.IBar` produced no registry-primary inheritance edge
 * even though the legacy heritage query covered them. The
 * EXTENDS-vs-IMPLEMENTS split is decided downstream from the resolved target's
 * symbol kind (`preEmitInheritanceEdges`), so all bases are emitted with the
 * same `inherits` kind here; the base lookup name is normalized to its bare
 * simple identifier (`IRepository<T>` → `IRepository`, `A.B.IFace` → `IFace`,
 * `Base(args)` primary-ctor base → `Base`, `MyAlias::Foo` → `Foo`) to match
 * the V1 simple-name `findClassBindingInScope` contract — exactly the bare
 * text `normalizeSupertypeName` (supertype-alternation.ts) reduces each shape
 * to on the legacy leg.
 */
function synthesizeCsharpInheritanceReferences(root: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  walkNamedTree(root, (node) => {
    if (
      node.type !== 'class_declaration' &&
      node.type !== 'interface_declaration' &&
      node.type !== 'record_declaration' &&
      node.type !== 'struct_declaration'
    ) {
      return;
    }
    const baseList = findNamedChild(node, 'base_list');
    if (baseList === null) return;
    for (const base of baseList.namedChildren) {
      if (base === null) continue;
      const nameNode = terminalTypeNameNode(base);
      if (nameNode === null) continue;
      if (isCsharpReservedTypeKeyword(nameNode.text)) continue;
      out.push({
        '@reference.inherits': nodeToCapture('@reference.inherits', base),
        '@reference.name': nodeToCapture('@reference.name', nameNode),
      });
    }
  });
  return out;
}

function synthesizeGenericTypeArgumentReferences(
  root: SyntaxNode,
  facts: ExplicitInvocationFacts,
): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  // Treat all generic type arguments as static type references, including
  // declaration signatures and call-site generic instantiations.
  walkNamedTree(root, (node) => {
    if (node.type !== 'generic_name') return;
    captureExplicitInvocation(node, facts);
    const args = findNamedChild(node, 'type_argument_list');
    if (args === null) return;

    for (const arg of args.namedChildren) {
      if (arg === null) continue;
      const nameNode = terminalTypeNameNode(arg);
      if (nameNode === null) continue;
      if (isCsharpReservedTypeKeyword(nameNode.text)) continue;
      out.push({
        '@reference.type': nodeToCapture('@reference.type', nameNode),
        '@reference.name': nodeToCapture('@reference.name', nameNode),
      });
    }
  });
  return out;
}

function terminalTypeNameNode(node: SyntaxNode): SyntaxNode | null {
  switch (node.type) {
    case 'identifier':
      return node;
    case 'nullable_type':
      return node.firstNamedChild === null ? null : terminalTypeNameNode(node.firstNamedChild);
    case 'qualified_name': {
      // `A.B.Base` -> tail identifier `Base`; `A.B.Base<T>` -> the tail is a
      // `generic_name`, so recurse to drop the type arguments and reach the
      // bare base identifier (#1951).
      const tail = node.lastNamedChild;
      return tail === null ? null : terminalTypeNameNode(tail);
    }
    case 'alias_qualified_name': {
      // `MyAlias::Foo` / `global::IDisposable` -> the `name` field is the bare
      // identifier (the `alias` is the qualifier). Mirrors
      // normalizeSupertypeName's `name`-field reduction for this shape (#1951).
      const name = node.childForFieldName('name');
      return name === null ? null : terminalTypeNameNode(name);
    }
    case 'primary_constructor_base_type': {
      // record base with a constructor call: `Base(args)` / `pkg.Base(id)` /
      // `Box<int>(id)`. The `type` field holds the supertype (identifier /
      // qualified_name / generic_name); the trailing argument_list is dropped.
      // Mirrors normalizeSupertypeName's `type`-field reduction (#1951).
      const type = node.childForFieldName('type');
      return type === null ? null : terminalTypeNameNode(type);
    }
    case 'generic_name':
      // generic_name has no `name` field (verified by real parse, #1920); the
      // base identifier is the first named child.
      return node.firstNamedChild;
    default:
      return null;
  }
}

function findNamedChild(node: SyntaxNode, type: string): SyntaxNode | null {
  for (const child of node.namedChildren) {
    if (child !== null && child.type === type) return child;
  }
  return null;
}

/** C# 12 primary constructor: `class X(a, b) { }` / `record X(a, b)`.
 *  The parameters are a bare `parameter_list` named child of the type
 *  declaration (no `constructor_declaration` node). Emit a synthetic
 *  @declaration.constructor match so the extractor creates a
 *  Constructor def in memberByOwner — free-call-fallback's
 *  `pickConstructorOrClass` then targets it for `new X(...)` calls. */
function synthesizePrimaryConstructor(typeNode: SyntaxNode): CaptureMatch | null {
  // Skip types with an explicit constructor_declaration — that would
  // create duplicate defs.
  const body = typeNode.childForFieldName('body');
  if (body !== null) {
    for (let i = 0; i < body.namedChildCount; i++) {
      const child = body.namedChild(i);
      if (child !== null && child.type === 'constructor_declaration') return null;
    }
  }
  let paramList: SyntaxNode | null = null;
  for (let i = 0; i < typeNode.namedChildCount; i++) {
    const child = typeNode.namedChild(i);
    if (child !== null && child.type === 'parameter_list') {
      paramList = child;
      break;
    }
  }
  if (paramList === null) return null;

  const nameNode = typeNode.childForFieldName('name');
  if (nameNode === null) return null;

  const paramCount = paramList.namedChildren.filter(
    (c) => c !== null && c.type === 'parameter',
  ).length;

  const m: Record<string, Capture> = {
    '@declaration.constructor': nodeToCapture('@declaration.constructor', paramList),
    '@declaration.name': syntheticCapture('@declaration.name', nameNode, nameNode.text),
    '@declaration.parameter-count': syntheticCapture(
      '@declaration.parameter-count',
      paramList,
      String(paramCount),
    ),
    '@declaration.required-parameter-count': syntheticCapture(
      '@declaration.required-parameter-count',
      paramList,
      String(paramCount),
    ),
  };
  return m;
}

function captureCallArguments(
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
  facts: ReturnType<typeof beginExtensionFacts>,
): void {
  if (grouped['@reference.arity']) return;
  const tag = [
    '@reference.call.member',
    '@reference.call.free',
    '@reference.call.constructor',
  ].find((kind) => nodes[kind] !== undefined);
  if (!tag) return;
  const call = nodes[tag];
  if (!['invocation_expression', 'object_creation_expression'].includes(call.type)) return;
  const args =
    call.childForFieldName('arguments')?.namedChildren.filter((c) => c.type === 'argument') ?? [];
  const values = args.map(argumentExpression);
  const types = callArgumentTypes(args, values, grouped[tag].range, facts);
  grouped['@reference.arity'] = syntheticCapture('@reference.arity', call, String(args.length));
  const positional = args.every((arg) => !arg.childForFieldName('name'));
  if (positional) {
    grouped['@reference.parameter-types'] = syntheticCapture(
      '@reference.parameter-types',
      call,
      JSON.stringify(types),
    );
  }
  if (
    (nodes['@reference.call.member'] || nodes['@reference.call.free']) &&
    nodes['@reference.name']
  ) {
    recordExtensionCall(
      facts,
      nodes['@reference.name'],
      args,
      types,
      values,
      (expr) => {
        const value = inferExpressionType(expr);
        return typeof value === 'string' ? value : '';
      },
      localReferenceArgument,
    );
  }
  if (positional) captureNumericLiteralShapes(grouped, call, values, types);
}

function callArgumentTypes(
  args: readonly SyntaxNode[],
  expressions: readonly (SyntaxNode | undefined)[],
  range: Capture['range'],
  facts: ReturnType<typeof beginExtensionFacts>,
): string[] {
  const values = args.map((arg, index) => inferArgType(arg, 0, expressions[index]));
  const types = values.map((value) => (typeof value === 'string' ? value : ''));
  if (values.some((value) => typeof value !== 'string')) {
    const key = positionKey(range);
    facts.members.calls[key] = values.map((value) => (typeof value === 'string' ? null : value));
  }
  return types;
}

// A newly typed literal and a construction such as new float() can have the
// same static type but different pre-existing overload evidence.
function captureNumericLiteralShapes(
  grouped: Record<string, Capture>,
  call: SyntaxNode,
  values: readonly (SyntaxNode | undefined)[],
  types: readonly string[],
): void {
  const changed = values.map((node, i) => {
    if (node?.type === 'real_literal') return types[i] !== 'double';
    if (node?.type === 'object_creation_expression' || node?.type === 'identifier')
      return types[i] === 'int' || types[i] === 'long';
    return node?.type === 'integer_literal' && types[i] !== 'int';
  });
  if (!changed.includes(true)) return;
  const shapes = types.map((type, i) => ({
    base: type,
    cv:
      values[i]?.type === 'object_creation_expression' || values[i]?.type === 'identifier'
        ? 'none'
        : 'unknown',
    pointerDepth: 0,
    indirection: changed[i] ? 'value' : 'unknown',
  }));
  grouped['@reference.parameter-type-classes'] = syntheticCapture(
    '@reference.parameter-type-classes',
    call,
    JSON.stringify(shapes),
  );
}

type SyntaxNode = ReturnType<ReturnType<typeof getCsharpParser>['parse']>['rootNode'];

/** A real literal's type from its suffix (C# §6.4.5.4): `m` is `decimal`,
 *  `f` is `float`, and `d` or no suffix is `double`. */
function realLiteralType(text: string): string {
  const suffix = text.at(-1)?.toLowerCase();
  const digits = text.replace(/[fmd]$/iu, '').replaceAll('_', '');
  if (suffix === 'm') return decimalFits(digits) ? 'decimal' : '';
  const value = Number(digits);
  if (suffix === 'f') return Number.isFinite(Math.fround(value)) ? 'float' : '';
  return Number.isFinite(value) ? 'double' : '';
}

// Compare decimal magnitudes as decimal digits: a binary double rounds both
// decimal.MaxValue and its successor to the same value.
function decimalFits(digits: string): boolean {
  const [mantissa, exponent = '0'] = digits.toLowerCase().split('e');
  const [whole, fraction = ''] = mantissa.split('.');
  const significant = (whole + fraction).replace(/^0+/u, '');
  if (!significant) return true;
  const places = significant.length - fraction.length + Number(exponent);
  const max = '79228162514264337593543950335';
  if (places !== max.length) return places < max.length;
  const leading = significant.slice(0, places).padEnd(places, '0');
  return leading < max || (leading === max && !/[1-9]/u.test(significant.slice(places)));
}

const INT_MAX = 2_147_483_647n;
const UINT_MAX = 4_294_967_295n;
const LONG_MAX = 9_223_372_036_854_775_807n;

/** The value of an integer literal without its suffix (`0x1F`, `0b101`,
 *  `1_000`), or `undefined` when it cannot be read. */
function integerLiteralValue(digits: string): bigint | undefined {
  try {
    return BigInt(digits.replaceAll('_', ''));
  } catch {
    return undefined;
  }
}

/** An integer literal's type (C# §6.4.5.3): the first type its suffix allows
 *  that can hold its value. No suffix allows `int`, `uint`, `long`, `ulong`;
 *  `u` allows `uint`, `ulong`; `l` allows `long`, `ulong`; `ul` is `ulong`.
 *  An unreadable or out-of-range token has no usable type. */
function integerLiteralType(text: string): string {
  // Hex and binary digits never include `u` or `l`.
  const suffix = /[ul]{1,2}$/iu.exec(text)?.[0].toLowerCase() ?? '';
  const isLong = suffix.includes('l');
  const isUnsigned = suffix.includes('u');
  const value = integerLiteralValue(text.slice(0, text.length - suffix.length));
  if (value === undefined || value > 18_446_744_073_709_551_615n) return '';
  if (isLong && isUnsigned) return 'ulong';
  if (value > LONG_MAX) return 'ulong';
  if (isLong) return 'long';
  if (value > UINT_MAX) return isUnsigned ? 'ulong' : 'long';
  if (isUnsigned) return 'uint';
  return value > INT_MAX ? 'uint' : 'int';
}

/** Return the static spelling, a member expression for workspace lookup,
 * or an empty spelling when the argument is opaque to overload ranking. */
function argumentExpression(arg: SyntaxNode): SyntaxNode | undefined {
  let value = arg.lastNamedChild;
  while (value?.type === 'comment') value = value.previousNamedSibling;
  return value ?? undefined;
}

function inferArgType(
  argNode: SyntaxNode,
  depth = 0,
  expr = argumentExpression(argNode),
): ArgumentValue {
  // A `ref`/`out`/`in` argument matches a mode-prefixed parameter spelling.
  if (argNode.children.some((c) => !c.isNamed && ARGUMENT_MODES.has(c.type))) return '';
  // `argument > expression` — tree-sitter-c-sharp wraps the value.
  if (!expr) return '';
  return inferExpressionType(expr, depth);
}

const ARGUMENT_MODES: ReadonlySet<string> = new Set(['ref', 'out', 'in']);

const SPELLED_TYPE_NAMES: ReadonlySet<string> = new Set([
  'qualified_name',
  'alias_qualified_name',
  'generic_name',
]);

function inferExpressionType(expr: SyntaxNode, depth = 0, asReceiver = false): ArgumentValue {
  if (depth > 12) return '';
  switch (expr.type) {
    case 'identifier':
      return (
        declaredIdentifierType(expr, depth) ?? {
          name: canonicalName(expr.text),
          ...(asReceiver && { typeReceiver: true }),
        }
      );
    case 'invocation_expression':
      return invocationResult(expr, depth);
    case 'member_access_expression':
      return memberExpression(expr, depth);
    case 'integer_literal':
      return integerLiteralType(expr.text);
    case 'real_literal':
      return realLiteralType(expr.text);
    case 'string_literal':
    case 'verbatim_string_literal':
    case 'interpolated_string_expression':
    case 'raw_string_literal':
      return 'string';
    case 'character_literal':
      return 'char';
    case 'boolean_literal':
      return 'bool';
    case 'null_literal':
      return 'null';
    case 'object_creation_expression': {
      const typeNode = expr.childForFieldName('type');
      if (typeNode === null) return '';
      // Constructions have their written type and do not receive literal conversions.
      if (typeNode.type === 'predefined_type') return typeNode.text;
      // `new Right.Item()` and `new List<A>()` keep their qualifier and type
      // arguments: erased to `Item` or `List`, they would match an `Item` or
      // `List<B>` parameter of a different type. They are spelled like the
      // declared parameter types that ranking compares them with.
      if (SPELLED_TYPE_NAMES.has(typeNode.type)) {
        return renderCsharpHeritageType(typeNode.text) ?? '';
      }
      return csharpTypeSpelling(typeNode);
    }
    default:
      return '';
  }
}

function invocationResult(node: SyntaxNode, depth: number): ArgumentValue {
  const callee = node.childForFieldName('function');
  const list = node.childForFieldName('arguments');
  if (!callee || !list) return '';
  const args = list.namedChildren.filter((arg): arg is SyntaxNode => arg?.type === 'argument');
  if (args.some((arg) => arg.childForFieldName('name'))) return '';
  // Only a known ordinary argument can prove an inner method applicable.
  const types = args.map((arg) => {
    const value = inferArgType(arg, depth + 1);
    return typeof value === 'string' ? value : '';
  });
  const member = memberExpression(callee, depth, types);
  if (typeof member === 'string') return member;
  const integers = args.map((arg) => {
    const value = arg.firstNamedChild;
    return value?.type === 'integer_literal' ? value.text : null;
  });
  return integers.some(Boolean) ? { ...member, integers } : member;
}

function memberExpression(node: SyntaxNode, depth: number, args?: string[]): ArgumentValue {
  if (node.type === 'identifier') {
    // A delegate parameter or local function can hide a member method.
    if (declaredIdentifierType(node, depth) !== undefined) return '';
    return { name: canonicalName(node.text), args };
  }
  if (node.type !== 'member_access_expression') return '';
  const name = node.childForFieldName('name');
  const owner = node.childForFieldName('expression');
  if (name?.type !== 'identifier' || !owner) return '';
  const receiver = owner.type === 'this' ? 'this' : inferExpressionType(owner, depth + 1, true);
  return receiver ? { receiver, name: canonicalName(name.text), args } : '';
}

/** The parameter-side spelling: simple name, generics and nullability erased. */
function csharpTypeSpelling(typeNode: SyntaxNode): string {
  return extractSimpleTypeName(typeNode) ?? typeNode.text.trim();
}

/** Local and parameter types used as values. Only simple declarations have
 * an unambiguous spelling here. Numeric variables carry nonconstant evidence. */
function variableTypeSpelling(
  typeNode: SyntaxNode | null,
  value: SyntaxNode | null = null,
  depth = 0,
): ArgumentValue {
  if (typeNode === null) return '';
  let spelling: ArgumentValue;
  if (typeNode.type === 'identifier' || typeNode.type === 'predefined_type') {
    spelling = csharpTypeSpelling(typeNode);
  } else if (
    typeNode.type === 'array_type' ||
    (typeNode.type === 'nullable_type' && typeNode.firstNamedChild?.type === 'array_type') ||
    (SPELLED_TYPE_NAMES.has(typeNode.type) &&
      /\b(?:List|ReadOnlySpan|Span)\s*</u.test(typeNode.text))
  ) {
    spelling = renderCsharpHeritageType(typeNode.text) ?? '';
  } else if (typeNode.type !== 'implicit_type') return '';
  // `var x = new T()` / `var s = "x"`; anything else needs inference.
  else spelling = value && value.type !== 'identifier' ? inferExpressionType(value, depth + 1) : '';
  const declaration = typeNode.parent?.parent;
  if (
    (spelling === 'int' || spelling === 'long') &&
    declaration?.type === 'local_declaration_statement' &&
    declaration.namedChildren.some((child) => child?.type === 'modifier' && child.text === 'const')
  )
    return '';
  return typeof spelling === 'string' && UNTYPED_VARIABLE_SPELLINGS.has(spelling) ? '' : spelling;
}

const UNTYPED_VARIABLE_SPELLINGS: ReadonlySet<string> = new Set(['null', 'dynamic']);

const CALLABLE_SCOPE_TYPES: ReadonlySet<string> = new Set([
  'method_declaration',
  'constructor_declaration',
  'destructor_declaration',
  'operator_declaration',
  'conversion_operator_declaration',
  'local_function_statement',
  'lambda_expression',
  'anonymous_method_expression',
]);

/** Callables that capture the names of the callable enclosing them. */
const CAPTURING_SCOPE_TYPES: ReadonlySet<string> = new Set([
  'local_function_statement',
  'lambda_expression',
  'anonymous_method_expression',
]);

/** An empty spelling is a claimed but opaque value. Only a genuine lexical
 * miss may fall back to a member on the enclosing type. */
function declaredIdentifierType(identifier: SyntaxNode, depth: number): ArgumentValue | undefined {
  const name = canonicalName(identifier.text);
  let child: SyntaxNode = identifier;
  for (let node = identifier.parent; node !== null; child = node, node = node.parent) {
    const callable = CALLABLE_SCOPE_TYPES.has(node.type);
    const found = callable
      ? callableVariableType(node, name)
      : statementVariableType(node, child, name, identifier.startIndex, depth);
    if (found !== undefined) return found;
    if (callable && !CAPTURING_SCOPE_TYPES.has(node.type)) break;
  }
  const owner = findEnclosingTypeDeclaration(identifier);
  const primary = owner && findNamedChild(owner, 'parameter_list');
  if (primary && parameterTypeOf(primary, name) !== undefined) return '';
  return name === 'value' ? '' : undefined;
}

function callableVariableType(scope: SyntaxNode, name: string): ArgumentValue | undefined {
  const param = parameterTypeOf(scope.childForFieldName('parameters'), name);
  if (param !== undefined) return param;
  return shadowNames(scope).has(name) ? '' : undefined;
}

// Pattern/out variables and local functions can shadow a
// member. A claim elsewhere in this callable conservatively vetoes the fallback.
const shadowNamesByTree = new WeakMap<object, Map<number, Set<string>>>();
const callableAncestors = [...CALLABLE_SCOPE_TYPES];
function shadowNames(scope: SyntaxNode): ReadonlySet<string> {
  let scopes = shadowNamesByTree.get(scope.tree);
  if (!scopes) {
    scopes = new Map();
    shadowNamesByTree.set(scope.tree, scopes);
  }
  const cached = scopes.get(scope.id);
  if (cached) return cached;
  const names = new Set<string>();
  const claims = scope.descendantsOfType([
    'declaration_pattern',
    'declaration_expression',
    'recursive_pattern',
    'list_pattern',
    'parenthesized_variable_designation',
    'tuple_pattern',
    'var_pattern',
    'local_function_statement',
    'type_parameter',
  ]);
  for (const claim of claims) {
    // A local function claims its own name here, but declarations inside
    // its body (or a lambda) belong to the nested callable.
    if (claim.closest(callableAncestors)?.id !== scope.id) continue;
    const name = claim.childForFieldName('name');
    const identifiers =
      name?.type === 'identifier' ? [name] : claim.descendantsOfType('identifier');
    for (const id of identifiers) names.add(canonicalName(id.text));
  }
  scopes.set(scope.id, names);
  return names;
}

function rangeName(clause: SyntaxNode): string | undefined {
  if (clause.type === 'identifier') return canonicalName(clause.text); // select/group ... into
  if (clause.type === 'from_clause')
    return canonicalName(clause.childForFieldName('name')?.text ?? '');
  if (!['let_clause', 'join_clause', 'join_into_clause'].includes(clause.type)) return;
  const type = clause.childForFieldName('type');
  const id = clause.namedChildren.find((n) => n.type === 'identifier' && n.id !== type?.id);
  return id && canonicalName(id.text);
}

/** A range variable starts after its source. The two keys of a join have
 * different scopes and a query continuation replaces all prior names. */
function queryClaims(query: SyntaxNode, use: SyntaxNode, name: string, at: number): boolean {
  if (use.type === 'join_clause') {
    const on = use.children.find((part) => part.type === 'on');
    const equals = use.children.find((part) => part.type === 'equals');
    if (equals && at >= equals.endIndex) return rangeName(use) === name;
    if (!on || at < on.endIndex) return false;
  }
  let claimed = false;
  for (const clause of query.namedChildren) {
    if (clause.id === use.id) break;
    if (clause.type === 'identifier') claimed = false;
    const into = clause.type === 'join_clause' && findNamedChild(clause, 'join_into_clause');
    if (rangeName(into || clause) === name) claimed = true;
  }
  return claimed;
}

/** A variable `node` declares and `use` (a child of `node`) can see. */
function statementVariableType(
  node: SyntaxNode,
  use: SyntaxNode,
  name: string,
  at: number,
  depth: number,
): ArgumentValue | undefined {
  switch (node.type) {
    case 'query_expression':
      return queryClaims(node, use, name, at) ? '' : undefined;
    case 'block':
    case 'switch_section':
      return localTypeBefore(node, name, at, depth);
    case 'using_statement':
      return declarationTypeOf(findNamedChild(node, 'variable_declaration'), name, depth);
    case 'for_statement':
      return declarationTypeOf(node.childForFieldName('initializer'), name, depth);
    case 'foreach_statement':
      // The iteration variable is in scope in the body, not the collection.
      return use.id === node.childForFieldName('body')?.id &&
        canonicalName(node.childForFieldName('left')?.text ?? '') === name
        ? variableTypeSpelling(node.childForFieldName('type'))
        : undefined;
    case 'catch_clause': {
      const declaration = findNamedChild(node, 'catch_declaration');
      return declaration &&
        canonicalName(declaration.childForFieldName('name')?.text ?? '') === name
        ? variableTypeSpelling(declaration.childForFieldName('type'))
        : undefined;
    }
    default:
      return undefined;
  }
}

/** A local of block `scope` whose declarator ends before offset `at`. An
 *  earlier declarator of the same statement counts: `T a = x, b = F(a);`. */
function localTypeBefore(
  scope: SyntaxNode,
  name: string,
  at: number,
  depth: number,
): ArgumentValue | undefined {
  const local = scopeLocals(scope).get(name);
  if (!local) return undefined;
  return local.end <= at ? variableTypeSpelling(local.type, local.value, depth) : '';
}

interface ScopeLocal {
  readonly end: number;
  readonly type: SyntaxNode | null;
  readonly value: SyntaxNode | null;
}

type LocalReference = Pick<ExtensionArgument, 'type' | 'storage' | 'integer'>;
const UNKNOWN_LOCAL: LocalReference = { type: '', storage: 'unknown' };

function localStorageEvidence(local: ScopeLocal, position: number): LocalReference {
  if (!local.type || local.end > position) return UNKNOWN_LOCAL;
  const type = local.type.type === 'ref_type' ? local.type.childForFieldName('type') : local.type;
  const spelling =
    type?.type === 'implicit_type' && local.value ? inferExpressionType(local.value) : type?.text;
  const declared = typeof spelling === 'string' ? spelling : '';
  const storage = local.value ? localStorage(local.type) : 'out-only';
  const integer = storage === 'invalid' ? constantIntegerValue(declared, local.value) : undefined;
  return { type: declared, storage, integer };
}

function callableStorageBoundary(node: SyntaxNode, name: string) {
  if (parameterTypeOf(node.childForFieldName('parameters'), name) !== undefined) return 'stop';
  if (shadowNames(node).has(name)) return 'shadowed';
  return CAPTURING_SCOPE_TYPES.has(node.type) ? 'continue' : 'stop';
}

/** A local shadows an enclosing field even when its type or assignment state is unknown. */
function localReferenceArgument(identifier: SyntaxNode): LocalReference | undefined {
  const name = canonicalName(identifier.text);
  let child = identifier;
  for (let node = identifier.parent; node; child = node, node = node.parent) {
    if (node.type === 'block' || node.type === 'switch_section') {
      const local = scopeLocals(node).get(name);
      if (local) return localStorageEvidence(local, identifier.startIndex);
      continue;
    }
    if (CALLABLE_SCOPE_TYPES.has(node.type)) {
      const boundary = callableStorageBoundary(node, name);
      if (boundary === 'shadowed') return UNKNOWN_LOCAL;
      if (boundary !== 'continue') break;
    } else if (statementVariableType(node, child, name, identifier.startIndex, 0) !== undefined) {
      return UNKNOWN_LOCAL;
    }
  }
  return undefined;
}

/** Locals per block, built once per block so each argument lookup is a map
 *  read rather than a scan of the statements before it. */
const scopeLocalsByTree = new WeakMap<object, Map<number, ReadonlyMap<string, ScopeLocal>>>();

function scopeLocals(scope: SyntaxNode): ReadonlyMap<string, ScopeLocal> {
  let byScope = scopeLocalsByTree.get(scope.tree);
  if (byScope === undefined) {
    byScope = new Map();
    scopeLocalsByTree.set(scope.tree, byScope);
  }
  let locals = byScope.get(scope.id);
  if (locals === undefined) {
    locals = collectScopeLocals(scope);
    byScope.set(scope.id, locals);
  }
  return locals;
}

function collectScopeLocals(scope: SyntaxNode): ReadonlyMap<string, ScopeLocal> {
  const locals = new Map<string, ScopeLocal>();
  for (const statement of scope.namedChildren) {
    if (statement?.type !== 'local_declaration_statement') continue;
    const declaration = findNamedChild(statement, 'variable_declaration');
    if (declaration !== null) addDeclaredLocals(declaration, locals);
  }
  return locals;
}

function addDeclaredLocals(declaration: SyntaxNode, locals: Map<string, ScopeLocal>): void {
  for (const declarator of declaration.namedChildren) {
    if (declarator?.type !== 'variable_declarator') continue;
    const identifier = declarator.childForFieldName('name');
    const spelling = identifier?.text;
    const name = spelling && canonicalName(spelling);
    // C# forbids redeclaring a local in one block (CS0128): first wins.
    if (name === undefined || locals.has(name)) continue;
    locals.set(name, {
      end: declarator.endIndex,
      type: declaration.childForFieldName('type'),
      value: declarator.lastNamedChild?.id === identifier?.id ? null : declarator.lastNamedChild,
    });
  }
}

function declarationTypeOf(
  declaration: SyntaxNode | null,
  name: string,
  depth: number,
): ArgumentValue | undefined {
  if (declaration?.type !== 'variable_declaration') return undefined;
  for (const declarator of declaration.namedChildren) {
    if (declarator?.type !== 'variable_declarator') continue;
    const declared = declarator.childForFieldName('name');
    if (declared === null || canonicalName(declared.text) !== name) continue;
    const value = declarator.lastNamedChild;
    return variableTypeSpelling(
      declaration.childForFieldName('type'),
      value === null || value.id === declared.id ? null : value,
      depth,
    );
  }
  return undefined;
}

function parameterTypeOf(parameters: SyntaxNode | null, name: string): ArgumentValue | undefined {
  if (parameters === null) return undefined;
  // `x => ...` — a single implicitly typed parameter.
  if (parameters.type === 'implicit_parameter' || parameters.type === 'identifier') {
    return canonicalName(parameters.text) === name ? '' : undefined;
  }
  for (const parameter of parameters.namedChildren) {
    const found = parameter === null ? undefined : singleParameterType(parameter, name);
    if (found !== undefined) return found;
  }
  return undefined;
}

function singleParameterType(parameter: SyntaxNode, name: string): ArgumentValue | undefined {
  // `params T[] name` sits bare in the parameter list.
  if (parameter.type === 'identifier')
    return canonicalName(parameter.text) === name ? '' : undefined;
  if (
    parameter.type !== 'parameter' ||
    canonicalName(parameter.childForFieldName('name')?.text ?? '') !== name
  ) {
    return undefined;
  }
  // A `ref`/`out`/`in` modifier says how callers pass the argument (`ref x`,
  // already untyped in `inferArgType`); in the body the parameter has its
  // declared type. An untyped lambda parameter has no type node.
  return variableTypeSpelling(parameter.childForFieldName('type'));
}
