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
import { isCsharpReservedTypeKeyword } from './identifiers.js';
import { csharpNullableConstraints } from './nullable-heritage.js';
import {
  beginExtensionFacts,
  recordExtensionCall,
  recordExtensionDeclaration,
} from './extension-facts.js';
import { computeCsharpArityMetadata } from './arity-metadata.js';
import { synthesizeCsharpReceiverBinding } from './receiver-binding.js';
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
  _filePath: string,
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

  const extensionFacts = beginExtensionFacts(_filePath);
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
    if (Object.keys(grouped).length === 0) continue;
    extendFileNamespace(grouped, nodeMap, tree.rootNode);
    appendCsharpMatch(out, grouped, nodeMap, extensionFacts);
  }

  out.push(...synthesizeGenericTypeArgumentReferences(tree.rootNode));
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

function synthesizeGenericTypeArgumentReferences(root: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  // Treat all generic type arguments as static type references, including
  // declaration signatures and call-site generic instantiations.
  walkNamedTree(root, (node) => {
    if (node.type !== 'generic_name') return;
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
  const call =
    nodes['@reference.call.member'] ??
    nodes['@reference.call.free'] ??
    nodes['@reference.call.constructor'];
  if (!call || !['invocation_expression', 'object_creation_expression'].includes(call.type)) return;
  const args =
    call.childForFieldName('arguments')?.namedChildren.filter((c) => c.type === 'argument') ?? [];
  const values = args.map((arg) => {
    let value = arg.lastNamedChild;
    while (value?.type === 'comment') value = value.previousNamedSibling;
    return value ?? undefined;
  });
  const types = values.map((value) => (value ? inferArgType(value) : ''));
  grouped['@reference.arity'] = syntheticCapture('@reference.arity', call, String(args.length));
  const positional = args.every((arg) => !arg.childForFieldName('name'));
  if (positional) {
    grouped['@reference.parameter-types'] = syntheticCapture(
      '@reference.parameter-types',
      call,
      JSON.stringify(types),
    );
  }
  // Only the candidate declaration identifies the parameter order of a named call.
  // Keep labels with their types until then, including on unqualified invocations.
  if (
    (nodes['@reference.call.member'] || (!positional && nodes['@reference.call.free'])) &&
    nodes['@reference.name']
  ) {
    recordExtensionCall(facts, nodes['@reference.name'], args, types, values);
  }
  if (positional) captureNumericLiteralShapes(grouped, call, values, types);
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
    return node?.type === 'integer_literal' && types[i] !== 'int';
  });
  if (!changed.includes(true)) return;
  // Preserve constant evidence for the conversion hook. We don't capture
  // corresponding parameter indirection here, so keep name matches available.
  const shapes = types.map((type, i) => ({
    base: type,
    cv: changed[i] ? 'const' : 'none',
    pointerDepth: 0,
    indirection: 'unknown',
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

/** Infer a C# argument's static type from literal / constructor
 *  patterns. Returns `''` when the arg has no statically-derivable
 *  type (e.g. identifier — would require full type inference). */
function inferArgType(expr: SyntaxNode): string {
  switch (expr.type) {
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
      return typeNode?.text ?? '';
    }
    default:
      return '';
  }
}
