/**
 * `emitScopeCaptures` for C#.
 *
 * Drives the C# scope query against tree-sitter-c-sharp and groups raw
 * matches into `CaptureMatch[]` for the central extractor. Layers one
 * synthesized stream on top today:
 *
 *   1. **Decomposed using directives** — each `using_directive` is
 *      re-emitted with `@import.kind/source/name/alias` markers so
 *      `interpretCsharpImport` can recover the ParsedImport shape
 *      without re-parsing raw text (see `import-decomposer.ts`).
 *
 * Receiver-binding synthesis (`this` / `base` type anchors) and arity
 * metadata synthesis (Unit 5) layer on top later.
 *
 * The worker also collects the member expressions and declarations needed
 * to type arguments once the workspace's partial types have been assembled.
 */

import type { Capture, CaptureMatch } from 'gitnexus-shared';
import {
  nodeIfType,
  nodeToCapture,
  syntheticCapture,
  walkNamedTree,
} from '../../utils/ast-helpers.js';
import { splitUsingDirective } from './import-decomposer.js';
import { canonicalName, isCsharpReservedTypeKeyword } from './identifiers.js';
import {
  beginArgumentFacts,
  captureMemberType,
  positionKey,
  type ArgumentFacts,
  type ArgumentValue,
} from './argument-evidence.js';
import { csharpNullableConstraints } from './nullable-heritage.js';
import { computeCsharpArityMetadata } from './arity-metadata.js';
import { renderCsharpHeritageType } from './heritage-type-shape.js';
import { synthesizeCsharpReceiverBinding } from './receiver-binding.js';
import { getCsharpParser, getCsharpScopeQuery } from './query.js';
import { recordCacheHit, recordCacheMiss } from './cache-stats.js';
import { extractSimpleTypeName } from '../../type-extractors/shared.js';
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

  const facts = beginArgumentFacts(filePath);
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
    if (Object.keys(grouped).length === 0) continue;
    appendCaptureMatch(grouped, nodeMap, tree.rootNode, facts, out);
  }

  out.push(...synthesizeGenericTypeArgumentReferences(tree.rootNode));
  out.push(...synthesizeCsharpInheritanceReferences(tree.rootNode));
  out.push(...synthesizeCsharpConstructorInitializerReferences(tree.rootNode));
  out.push(...synthesizeCallableFlowCaptures(tree.rootNode, CSHARP_CALLABLE_CAPTURE_OPTIONS));

  return out;
}

type CaptureGroup = Record<string, Capture>;
type CapturedNodes = Record<string, SyntaxNode>;

function captureDeclarationContext(
  grouped: CaptureGroup,
  nodeMap: CapturedNodes,
  root: SyntaxNode,
  facts: ArgumentFacts,
): void {
  const member = nodeMap['@declaration.method'] ?? nodeMap['@declaration.property'];
  const memberName = grouped['@declaration.name'];
  if (member && memberName) captureMemberType(facts, memberName.range, member);

  // The grammar ends this node at the semicolon. Its lexical scope includes
  // the declarations and usings that follow it in the compilation unit.
  const namespace = grouped['@scope.namespace'];
  if (namespace && nodeMap['@scope.namespace']?.type === 'file_scoped_namespace_declaration') {
    grouped['@scope.namespace'] = {
      ...namespace,
      range: {
        ...namespace.range,
        endLine: root.endPosition.row + 1,
        endCol: root.endPosition.column,
      },
    };
  }
}

function captureDeclarationSignature(grouped: CaptureGroup, nodeMap: CapturedNodes): void {
  const formals = nodeMap['@declaration.type-parameters'];
  if (formals?.parent && !grouped['@declaration.method']) {
    const constraints = csharpNullableConstraints(formals.parent);
    if (constraints) {
      grouped['@declaration.template-constraints'] = syntheticCapture(
        '@declaration.template-constraints',
        formals,
        JSON.stringify(constraints),
      );
    }
  }
  const tag = FUNCTION_DECL_TAGS.find((t) => grouped[t] !== undefined);
  const fnNode = tag && nodeIfType(nodeMap[tag], ...FUNCTION_NODE_TYPES);
  if (!fnNode) return;
  const arity = computeCsharpArityMetadata(fnNode);
  if (arity.parameterCount !== undefined) {
    grouped['@declaration.parameter-count'] = syntheticCapture(
      '@declaration.parameter-count',
      fnNode,
      String(arity.parameterCount),
    );
  }
  if (arity.requiredParameterCount !== undefined) {
    grouped['@declaration.required-parameter-count'] = syntheticCapture(
      '@declaration.required-parameter-count',
      fnNode,
      String(arity.requiredParameterCount),
    );
  }
  if (arity.declaredParameterTypes) {
    grouped['@declaration.declared-parameter-types'] = syntheticCapture(
      '@declaration.declared-parameter-types',
      fnNode,
      JSON.stringify(arity.declaredParameterTypes),
    );
  }
  if (arity.parameterTypes !== undefined) {
    grouped['@declaration.parameter-types'] = syntheticCapture(
      '@declaration.parameter-types',
      fnNode,
      JSON.stringify(arity.parameterTypes),
    );
  }
}

function captureCallReference(
  grouped: CaptureGroup,
  nodeMap: CapturedNodes,
  facts: ArgumentFacts,
): void {
  // Qualified constructor calls — `new Ns.Foo()`, `new A.B.Foo()`,
  // `new Ns.Box<int>()` — bind only `@reference.call.constructor.qualified`
  // with NO `@reference.name`, so the central extractor falls back to the
  // whole-expression anchor and the reference name becomes the raw
  // `new Ns.Foo()` text (never resolves). Derive the bare simple-name tail via
  // the same `terminalTypeNameNode` helper the inheritance synth uses — it
  // handles qualified_name, a generic tail (`Ns.Box<int>` → `Box`), and
  // alias_qualified_name (`global::Ns.Foo`). Mirrors Java F35 (#1928).
  if (
    grouped['@reference.call.constructor.qualified'] !== undefined &&
    grouped['@reference.name'] === undefined
  ) {
    const qNode = nodeMap['@reference.call.constructor.qualified'];
    const nameNode = qNode === undefined ? null : terminalTypeNameNode(qNode);
    if (nameNode !== null) {
      grouped['@reference.name'] = nodeToCapture('@reference.name', nameNode);
      const qText = qNode.text.trim();
      if (qText.length > 0 && qText !== nameNode.text) {
        grouped['@reference.qualified-name'] = syntheticCapture(
          '@reference.qualified-name',
          qNode,
          qText,
        );
      }
    }
  }

  // Synthesize `@reference.arity` on every callsite so the
  // registry's arity filter can narrow overloads. Count the
  // `argument` named children of the backing `argument_list`.
  // Python doesn't synthesize this today; C# needs it because the
  // language has method overloading and the suite asserts overload
  // resolution.
  const callTag = (
    ['@reference.call.free', '@reference.call.member', '@reference.call.constructor'] as const
  ).find((t) => grouped[t] !== undefined);
  if (callTag !== undefined && grouped['@reference.arity'] === undefined) {
    const callNode = nodeIfType(
      nodeMap[callTag],
      'invocation_expression',
      'object_creation_expression',
    );
    if (callNode !== null) {
      captureCallArguments(callNode, grouped, grouped[callTag].range, facts);
    }
  }
}

function appendCaptureMatch(
  grouped: CaptureGroup,
  nodeMap: CapturedNodes,
  root: SyntaxNode,
  facts: ArgumentFacts,
  out: CaptureMatch[],
): void {
  captureDeclarationContext(grouped, nodeMap, root, facts);
  if (grouped['@import.statement']) {
    const stmt = nodeIfType(nodeMap['@import.statement'], 'using_directive');
    const decomposed = stmt && splitUsingDirective(stmt);
    if (!decomposed) synthesizeReceiverChainCapture(grouped, nodeMap['@reference.receiver']);
    out.push(decomposed ?? grouped);
    return;
  }
  if (grouped['@reference.read.member']) {
    const member = nodeIfType(nodeMap['@reference.read.member'], 'member_access_expression');
    if (!member || !shouldEmitReadMember(member)) return;
  }
  if (grouped['@scope.function']) {
    synthesizeReceiverChainCapture(grouped, nodeMap['@reference.receiver']);
    out.push(grouped);
    const fn = nodeIfType(nodeMap['@scope.function'], ...FUNCTION_NODE_TYPES);
    if (fn) out.push(...synthesizeCsharpReceiverBinding(fn));
    return;
  }
  captureDeclarationSignature(grouped, nodeMap);
  captureCallReference(grouped, nodeMap, facts);
  synthesizeReceiverChainCapture(grouped, nodeMap['@reference.receiver']);
  out.push(grouped);
  // A class or record with a primary parameter list also declares a constructor.
  const owner = nodeIfType(
    nodeMap['@declaration.class'] ?? nodeMap['@declaration.record'],
    'class_declaration',
    'record_declaration',
  );
  const primary = owner && synthesizePrimaryConstructor(owner);
  if (primary) out.push(primary);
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
 *     imply implicit `System.Object` — no `@reference` is emitted when the first
 *     non-builtin base would be an interface-only target (resolution also drops
 *     Interface-typed constructor targets in `free-call-fallback`).
 * Arity is attached for overload disambiguation, mirroring `new X(...)`.
 */
function synthesizeCsharpConstructorInitializerReferences(root: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  walkNamedTree(root, (node) => {
    if (node.type !== 'constructor_initializer') return;

    let kind: 'base' | 'this' | null = null;
    for (let i = 0; i < node.childCount; i++) {
      const t = node.child(i)?.type;
      if (t === 'base' || t === 'this') {
        kind = t;
        break;
      }
    }
    if (kind === null) return;

    const enclosingType = findEnclosingTypeDeclaration(node);
    if (enclosingType === null) return;

    let targetNameNode: SyntaxNode | null = null;
    if (kind === 'this') {
      targetNameNode = enclosingType.childForFieldName('name');
    } else {
      const baseList = findNamedChild(enclosingType, 'base_list');
      if (baseList === null) return;
      // Prefer the first non-builtin entry (idiomatically the base class). When
      // the list is interface-only (`class C : IFoo`), do not synthesize a
      // `base(...)` ref — valid C# chains to implicit Object, not IFoo (#2046).
      let sawNonBuiltin = false;
      for (const base of baseList.namedChildren) {
        if (base === null) continue;
        const n = terminalTypeNameNode(base);
        if (n === null || isCsharpReservedTypeKeyword(n.text)) continue;
        sawNonBuiltin = true;
        targetNameNode = n;
        break;
      }
      if (!sawNonBuiltin) return;
    }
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

type SyntaxNode = ReturnType<ReturnType<typeof getCsharpParser>['parse']>['rootNode'];

function captureCallArguments(
  callNode: SyntaxNode,
  grouped: Record<string, Capture>,
  range: Capture['range'],
  facts: ArgumentFacts,
): void {
  const argList = callNode.childForFieldName('arguments');
  const args =
    argList === null
      ? []
      : argList.namedChildren.filter((c) => c !== null && c.type === 'argument');
  grouped['@reference.arity'] = syntheticCapture('@reference.arity', callNode, String(args.length));

  // Infer argument types so overload disambiguation can narrow
  // same-arity candidates by parameter type; `''` marks an unknown
  // type. A named argument binds by parameter name, so once one is
  // present no argument's slot is known and every type is unknown.
  const named = args.some((arg) => arg!.childForFieldName('name') !== null);
  const values = args.map((arg) => (named ? '' : inferArgType(arg!)));
  const argTypes = values.map((value) => (typeof value === 'string' ? value : ''));
  if (values.some((value) => typeof value !== 'string')) {
    facts.calls[positionKey(range)] = values.map((value) =>
      typeof value === 'string' ? null : value,
    );
  }
  grouped['@reference.parameter-types'] = syntheticCapture(
    '@reference.parameter-types',
    callNode,
    JSON.stringify(argTypes),
  );
}

/** Return the static spelling, a member expression for workspace lookup,
 * or an empty spelling when the argument is opaque to overload ranking. */
function inferArgType(argNode: SyntaxNode, depth = 0): ArgumentValue {
  // A `ref`/`out`/`in` argument matches a mode-prefixed parameter spelling.
  if (argNode.children.some((c) => !c.isNamed && ARGUMENT_MODES.has(c.type))) return '';
  // `argument > expression` — tree-sitter-c-sharp wraps the value.
  const expr = argNode.namedChild(0);
  if (expr === null) return '';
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
      // `new string(chars)` is a `string`; `new int()` is not a constant, so
      // it gets no constant conversions and stays unknown like an `int` local.
      if (typeNode.type === 'predefined_type') {
        return UNTYPED_VARIABLE_SPELLINGS.has(typeNode.text) ? '' : typeNode.text;
      }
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
  const types = args
    .map((arg) => inferArgType(arg, depth + 1))
    .map((v) => (typeof v === 'string' ? v : ''));
  return memberExpression(callee, depth, types);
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

/** C# §6.4.5.3: an unsuffixed literal takes the first of int, uint, long,
 *  ulong that holds its value; `U` and `L` suffixes narrow that list. */
function integerLiteralType(text: string): string {
  const match = /^(0[xX][\da-fA-F_]+|0[bB][01_]+|\d[\d_]*)([uUlL]*)$/.exec(text);
  if (match === null) return '';
  let value: bigint;
  try {
    value = BigInt(match[1]!.replaceAll('_', ''));
  } catch {
    return '';
  }
  const order = INTEGER_LITERAL_TYPES.get(match[2]!.toLowerCase()) ?? [];
  return order.find((type) => value <= INTEGER_MAX[type]!) ?? '';
}

const INTEGER_LITERAL_TYPES: ReadonlyMap<string, readonly string[]> = new Map([
  ['', ['int', 'uint', 'long', 'ulong']],
  ['u', ['uint', 'ulong']],
  ['l', ['long', 'ulong']],
  ['ul', ['ulong']],
  ['lu', ['ulong']],
]);

const INTEGER_MAX: Readonly<Record<string, bigint>> = {
  int: 0x7fffffffn,
  uint: 0xffffffffn,
  long: 0x7fffffffffffffffn,
  ulong: 0xffffffffffffffffn,
};

function realLiteralType(text: string): string {
  const suffix = text.at(-1)!.toLowerCase();
  if (suffix === 'f') return 'float';
  if (suffix === 'm') return 'decimal';
  return 'double';
}

/** The parameter-side spelling: simple name, generics and nullability erased. */
function csharpTypeSpelling(typeNode: SyntaxNode): string {
  return extractSimpleTypeName(typeNode) ?? typeNode.text.trim();
}

/** A variable's declared type as an argument spelling. `int` and `long`
 *  variables stay unknown: the constant conversions `csharpConversionRank`
 *  grants their literals (`5` → `ulong`) do not apply to variables. So do
 *  types the erased spelling would merge with another (`bool?` with `bool`,
 *  `Left.Item` with `Right.Item`, `List<A>` with `List<B>`). */
function variableTypeSpelling(
  typeNode: SyntaxNode | null,
  value: SyntaxNode | null = null,
  depth = 0,
): ArgumentValue {
  if (typeNode === null) return '';
  let spelling: ArgumentValue;
  if (typeNode.type === 'identifier' || typeNode.type === 'predefined_type') {
    spelling = csharpTypeSpelling(typeNode);
  } else if (typeNode.type !== 'implicit_type') return '';
  // `var x = new T()` / `var s = "x"`; anything else needs inference.
  else
    spelling = !value || value.type === 'identifier' ? '' : inferExpressionType(value, depth + 1);
  return typeof spelling === 'string' && UNTYPED_VARIABLE_SPELLINGS.has(spelling) ? '' : spelling;
}

const UNTYPED_VARIABLE_SPELLINGS: ReadonlySet<string> = new Set(['int', 'long', 'null', 'dynamic']);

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

// Pattern/out variables, query bindings and local functions can shadow a
// member. A claim elsewhere in this callable conservatively vetoes the fallback.
const shadowNamesByTree = new WeakMap<object, Map<number, Set<string>>>();
function shadowNames(scope: SyntaxNode): ReadonlySet<string> {
  let scopes = shadowNamesByTree.get(scope.tree);
  if (!scopes) shadowNamesByTree.set(scope.tree, (scopes = new Map()));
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
    'query_expression',
    'local_function_statement',
    'type_parameter',
  ]);
  for (const claim of claims) {
    const name = claim.childForFieldName('name');
    const identifiers =
      name?.type === 'identifier' ? [name] : claim.descendantsOfType('identifier');
    for (const id of identifiers) names.add(canonicalName(id.text));
  }
  scopes.set(scope.id, names);
  return names;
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
    const spelling = declarator.childForFieldName('name')?.text;
    const name = spelling && canonicalName(spelling);
    // C# forbids redeclaring a local in one block (CS0128): first wins.
    if (name === undefined || locals.has(name)) continue;
    locals.set(name, {
      end: declarator.endIndex,
      type: declaration.childForFieldName('type'),
      value: declarator.lastNamedChild,
    });
  }
}

function declarationTypeOf(
  declaration: SyntaxNode | null,
  name: string,
  depth: number,
): ArgumentValue | undefined {
  if (declaration === null || declaration.type !== 'variable_declaration') return undefined;
  for (const declarator of declaration.namedChildren) {
    if (declarator === null || declarator.type !== 'variable_declarator') continue;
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
