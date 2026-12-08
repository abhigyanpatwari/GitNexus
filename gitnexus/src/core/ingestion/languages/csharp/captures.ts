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
 * Pure given the input source text. No I/O, no globals consulted.
 */

import { SupportedLanguages, type Capture, type CaptureMatch } from 'gitnexus-shared';
import { csharpMethodConfig } from '../../method-extractors/configs/csharp.js';
import type { ParameterInfo } from '../../method-types.js';
import {
  nodeIfType,
  nodeToCapture,
  syntheticCapture,
  walkNamedTree,
} from '../../utils/ast-helpers.js';
import { splitUsingDirective } from './import-decomposer.js';
import { canonicalName, isCsharpReservedTypeKeyword } from './identifiers.js';
import { csharpNullableConstraints } from './nullable-heritage.js';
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

const simpleTypeConstraints = new Set(['class', 'struct']);
const constructionModifiers = new Set([
  'public',
  'private',
  'protected',
  'internal',
  'file',
  'static',
  'abstract',
]);
const constructionDeclarations = new Set([
  'class_declaration',
  'interface_declaration',
  'struct_declaration',
  'record_declaration',
  'enum_declaration',
  'constructor_declaration',
]);

function captureConstructorParameterTypes(
  group: Record<string, Capture>,
  owner: SyntaxNode,
  params: readonly ParameterInfo[],
): void {
  if (!params.length) return;
  const types = params.map((p) => {
    const mode = /^(?:ref|in|out)\s+/u.exec(p.type ?? '')?.[0] ?? '';
    return mode + (p.rawType ?? p.type ?? '');
  });
  const tag = '@declaration.declared-parameter-types';
  group[tag] = syntheticCapture(tag, owner, JSON.stringify(types));
}

/** Keep the declaration facts needed at a construction site across worker/cache boundaries. */
function captureConstructionModifiers(
  grouped: Record<string, Capture>,
  owner?: SyntaxNode | null,
): void {
  if (!owner || !constructionDeclarations.has(owner.type)) return;
  const modifiers = owner.namedChildren
    .filter((child) => child.type === 'modifier' && constructionModifiers.has(child.text))
    .map((child) => child.text);
  if (
    owner.namedChildren.some(
      (clause) =>
        clause.type === 'type_parameter_constraints_clause' &&
        clause.namedChildren.some(
          (constraint) =>
            constraint.type === 'type_parameter_constraint' &&
            !simpleTypeConstraints.has(constraint.firstChild?.type ?? ''),
        ),
    )
  )
    modifiers.push('other generic constraints');
  if (modifiers.length) {
    const tag = '@declaration.value-namespace-restrictions';
    grouped[tag] = syntheticCapture(tag, owner, JSON.stringify(modifiers));
  }
}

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
    // The grammar ends this node at the semicolon. Its lexical scope includes
    // the declarations and usings that follow it in the compilation unit.
    const namespace = grouped['@scope.namespace'];
    if (namespace && nodeMap['@scope.namespace']?.type === 'file_scoped_namespace_declaration') {
      grouped['@scope.namespace'] = {
        ...namespace,
        range: {
          ...namespace.range,
          endLine: tree.rootNode.endPosition.row + 1,
          endCol: tree.rootNode.endPosition.column,
        },
      };
    }

    // Decompose each `using_directive` so `interpretCsharpImport` sees
    // the kind/source/name/alias markers it consumes. Raw query match
    // only carries the @import.statement anchor.
    if (grouped['@import.statement'] !== undefined) {
      const stmtNode = nodeIfType(nodeMap['@import.statement'], 'using_directive');
      if (stmtNode !== null) {
        const decomposed = splitUsingDirective(stmtNode);
        if (decomposed !== null) {
          out.push(decomposed);
          continue;
        }
      }
      // Defensive fallback: emit the raw match so the extractor at
      // least sees an anchor, even without markers.
      // Structural receiver chain for a call whose receiver is itself an
      // expression, so resolution can type it by folding over structure
      // instead of re-parsing the receiver's source text. Self-gating: a
      // non-call match, an absent receiver, or a chain with no nameable base
      // all leave `grouped` untouched.
      synthesizeReceiverChainCapture(grouped, nodeMap['@reference.receiver']);
      out.push(grouped);
      continue;
    }

    if (grouped['@reference.read.member'] !== undefined) {
      const memberNode = nodeIfType(nodeMap['@reference.read.member'], 'member_access_expression');
      if (memberNode === null || !shouldEmitReadMember(memberNode)) {
        continue;
      }
    }

    // Synthesize `this` / `base` receiver type-bindings on every
    // instance method-like. Tree-sitter can't cleanly express "the
    // implicit receiver of a non-static member of a class/struct/
    // record/interface" via a static `.scm` pattern, so we walk up
    // the AST in code. Mirrors Python's `self`/`cls` synthesis on
    // `@scope.function` matches.
    if (grouped['@scope.function'] !== undefined) {
      // Structural receiver chain for a call whose receiver is itself an
      // expression, so resolution can type it by folding over structure
      // instead of re-parsing the receiver's source text. Self-gating: a
      // non-call match, an absent receiver, or a chain with no nameable base
      // all leave `grouped` untouched.
      synthesizeReceiverChainCapture(grouped, nodeMap['@reference.receiver']);
      out.push(grouped);
      const fnNode = nodeIfType(nodeMap['@scope.function'], ...FUNCTION_NODE_TYPES);
      if (fnNode !== null) {
        for (const synth of synthesizeCsharpReceiverBinding(fnNode)) {
          out.push(synth);
        }
      }
      continue;
    }

    // Synthesize arity metadata on function-like declarations so the
    // registry can narrow overloads (C# relies heavily on this). Mirrors
    // Python's captures.ts pattern — one anchor per match, so we find
    // the first tag that matches.
    captureConstructionModifiers(grouped, nodeMap['@declaration.name']?.parent);
    const constructor = nodeMap['@declaration.constructor'];
    if (constructor)
      captureConstructorParameterTypes(
        grouped,
        constructor,
        csharpMethodConfig.extractParameters?.(constructor) ?? [],
      );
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

    const declTag = FUNCTION_DECL_TAGS.find((t) => grouped[t] !== undefined);
    if (declTag !== undefined) {
      const fnNode = nodeIfType(nodeMap[declTag], ...FUNCTION_NODE_TYPES);
      if (fnNode !== null) {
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
    }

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
        const argList = callNode.childForFieldName('arguments');
        const args =
          argList === null
            ? []
            : argList.namedChildren.filter((c) => c !== null && c.type === 'argument');
        grouped['@reference.arity'] = syntheticCapture(
          '@reference.arity',
          callNode,
          String(args.length),
        );

        // Infer argument types from literal nodes so overload
        // disambiguation can narrow same-arity candidates by param
        // type. Non-literal arguments emit empty string to indicate
        // "unknown" — consumers treat unknown as any-match.
        const argumentType =
          callTag === '@reference.call.constructor' ? constructorArgumentType : inferArgType;
        const argTypes = args.map((arg) => (arg ? argumentType(arg) : ''));
        grouped['@reference.parameter-types'] = syntheticCapture(
          '@reference.parameter-types',
          callNode,
          JSON.stringify(argTypes),
        );
      }
    }

    // Structural receiver chain for a call whose receiver is itself an
    // expression, so resolution can type it by folding over structure
    // instead of re-parsing the receiver's source text. Self-gating: a
    // non-call match, an absent receiver, or a chain with no nameable base
    // all leave `grouped` untouched.
    synthesizeReceiverChainCapture(grouped, nodeMap['@reference.receiver']);
    out.push(grouped);

    // Synthesize primary-constructor declarations on class/record
    // declarations that carry a `parameter_list` child (C# 12 syntax
    // `public class User(string name, int age) { ... }` or
    // `public record Person(string FirstName, string LastName)`).
    // Legacy `csharpMethodConfig.extractPrimaryConstructor` runs via
    // the parse phase; the scope-resolution path needs its own emit so
    // `new User(...)` resolves to a Constructor def in memberByOwner.
    if (
      grouped['@declaration.class'] !== undefined ||
      grouped['@declaration.record'] !== undefined
    ) {
      const typeNode = nodeIfType(
        nodeMap['@declaration.class'] ?? nodeMap['@declaration.record'],
        'class_declaration',
        'record_declaration',
      );
      if (typeNode !== null) {
        const synth = synthesizePrimaryConstructor(typeNode, _filePath);
        if (synth !== null) out.push(synth);
      }
    }
  }

  out.push(...synthesizeGenericTypeArgumentReferences(tree.rootNode));
  out.push(...synthesizeCsharpInheritanceReferences(tree.rootNode));
  out.push(...synthesizeCsharpConstructorInitializerReferences(tree.rootNode));
  out.push(...synthesizeCallableFlowCaptures(tree.rootNode, CSHARP_CALLABLE_CAPTURE_OPTIONS));

  return out;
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
function synthesizePrimaryConstructor(typeNode: SyntaxNode, filePath: string): CaptureMatch | null {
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

  const primary = csharpMethodConfig.extractPrimaryConstructor?.(typeNode, {
    filePath,
    language: SupportedLanguages.CSharp,
  });
  if (!primary) return null;
  const params = primary.parameters;
  const paramCount = params.length;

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
      String(params.filter((p) => !p.isOptional && !p.isVariadic).length),
    ),
  };
  captureConstructorParameterTypes(m, paramList, params);
  const visibility = '@declaration.value-namespace-restrictions';
  m[visibility] = syntheticCapture(visibility, paramList, JSON.stringify(['public']));
  return m;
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

/** A parameter supplies its declared type inside its own callable. */
function constructorParameterType(expr: SyntaxNode): string {
  const name = canonicalName(expr.text);
  for (let owner = expr.parent; owner; owner = owner.parent) {
    if (!CSHARP_CALLABLE_CAPTURE_OPTIONS.functionNodeTypes.has(owner.type)) continue;
    const params = owner.childForFieldName('parameters')?.namedChildren;
    const parameter = params?.find(
      (p) => canonicalName(p.childForFieldName('name')?.text ?? '') === name,
    );
    return parameter?.childForFieldName('type')?.text ?? '';
  }
  return '';
}

function constructorArgumentType(arg: SyntaxNode): string {
  if (arg.childCount !== 1) return '';
  const expr = arg.firstNamedChild;
  if (expr?.type === 'identifier') return constructorParameterType(expr);
  if (expr?.type === 'integer_literal') return integerLiteralType(expr.text);
  if (expr?.type === 'real_literal') return realLiteralType(expr.text);
  return inferArgType(arg);
}

/** Infer a C# argument's static type from literal / constructor
 *  patterns. Returns `''` when the arg has no statically-derivable
 *  type (e.g. identifier — would require full type inference). */
function inferArgType(argNode: SyntaxNode): string {
  // `argument > expression` — tree-sitter-c-sharp wraps the value.
  const expr = argNode.namedChild(0);
  if (expr === null) return '';
  switch (expr.type) {
    case 'integer_literal':
      return 'int';
    case 'real_literal':
      return 'double';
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
