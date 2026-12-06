/**
 * `emitScopeCaptures` for Swift.
 *
 * Drives the Swift scope query against tree-sitter-swift and groups raw
 * matches into `CaptureMatch[]` for the central extractor. Synthesizes
 * several streams on top of the raw query captures:
 *
 *   1. **Decomposed imports** — each `import_declaration` is re-emitted
 *      with `@import.kind/source/name` markers (and `@import.testable`
 *      when present) so `interpretSwiftImport` recovers the ParsedImport
 *      shape without re-parsing raw text (`import-decomposer.ts`).
 *   2. **Optional bindings** — each clause of `if let` / `guard let` /
 *      `while let` synthesizes a binding by walking the anchored statement
 *      (`@optional.binding`): `@type-binding.constructor` for a call
 *      (name → callee), `@type-binding.annotation` for a written type, and
 *      `@type-binding.alias` for a plain optional parameter or a name an
 *      earlier clause typed. `for u in users` likewise synthesizes the loop
 *      variable's binding (`@loop.binding`).
 *   3. **Receiver bindings** — `self` (+ `super`) `@type-binding.self`
 *      anchors on every instance method/init (`receiver-binding.ts`).
 *   4. **Signature bindings** — parameter-type and return-type
 *      `@type-binding.*` synthesized from the function node, because
 *      Swift's grammar reuses the `name:` field for func-name / param /
 *      return so a query can't disambiguate (`signature-bindings.ts`).
 *   5. **Arity metadata** — `@declaration.parameter-count` etc. on
 *      function-like declarations and `@reference.arity` on call sites,
 *      so the registry can narrow by arity (`arity-metadata.ts`).
 *
 * Extension handling: a `class_declaration` whose `name:` is a
 * `(user_type …)` is an `extension Foo { … }`. The query tags it
 * `@declaration.extension`; we re-key it to `@declaration.class` with a
 * synthesized `@declaration.name` of the extended type so its members
 * hoist onto `Foo`'s scope (`populateClassOwnedMembers` completes the
 * ownership stamp) — the same mechanism C# uses for `partial class`.
 *
 * Not pure: besides returning the captures (no I/O; they depend only on the
 * source text), it writes the module-level latest-file slot of the file's
 * name facts (`name-facts.ts`), which the provider reads back as the
 * capture side channel right after; a later call for another file
 * replaces it.
 */

import type { Capture, CaptureMatch } from 'gitnexus-shared';
import {
  nodeIfType,
  nodeToCapture,
  syntheticCapture,
  walkNamedTree,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { splitSwiftImport } from './import-decomposer.js';
import { swiftQualifiedBaseTail } from './base-type.js';
import { computeSwiftArityMetadata } from './arity-metadata.js';
import {
  findEnclosingTypeDeclaration,
  synthesizeSwiftReceiverBinding,
} from './receiver-binding.js';
import { synthesizeSwiftSignatureBindings } from './signature-bindings.js';
import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';
import { getSwiftParser, getSwiftScopeQuery } from './query.js';
import { preprocessSwiftConditionalDirectives } from './conditional-directive-preprocess.js';
import { recordCacheHit, recordCacheMiss } from './cache-stats.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { synthesizeCallableFlowCaptures } from '../../utils/callable-flow-captures.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';
import { recordSwiftNameFacts } from './name-facts.js';

const SWIFT_INTEGER_LITERALS = new Set([
  'integer_literal',
  'hex_literal',
  'oct_literal',
  'bin_literal',
]);

/**
 * A Swift subscript (`repos[0]`, a call node whose suffix is `[...]`) selects
 * one element only with a single unlabeled integer-literal operand. A range, a
 * range held in a variable, a labeled operand (`repos[keyPath: 0]`, a
 * user-defined subscript) or any other operand may select a slice or call an
 * overload, so it is left unresolved.
 */
function swiftSubscriptSelectsElement(subscript: SyntaxNode): boolean {
  const operands = subscript.lastNamedChild?.firstNamedChild?.namedChildren ?? [];
  if (operands.length !== 1) return false;
  const [operand] = operands;
  if (operand.childForFieldName('name') !== null) return false;
  return SWIFT_INTEGER_LITERALS.has((operand.childForFieldName('value') ?? operand).type);
}

/**
 * Structural receiver chain for a call whose receiver is itself an
 * expression, so resolution can type it by folding over structure instead of
 * re-parsing the receiver's source text. Self-gating: a non-call match, an
 * absent receiver, or a chain with no nameable base all leave `grouped`
 * untouched.
 */
function synthesizeSwiftReceiverChain(
  grouped: Record<string, Capture>,
  receiverNode: SyntaxNode | undefined,
): void {
  synthesizeReceiverChainCapture(grouped, receiverNode, undefined, swiftSubscriptSelectsElement);
}

/**
 * Name of the type that lexically owns `node` — the nearest enclosing
 * `class_declaration` (which in tree-sitter-swift is also how `struct` and
 * `extension` parse) or `protocol_declaration`.
 *
 * Qualifies a method def as `<Type>.<method>` (#2807 follow-up). Swift's
 * structure phase already keys the graph node that way (`A.run#1`), but the
 * resolver-side def carried only `run`, and the bridge's every label-scoped key
 * is built from the def's name — so two classes in one file each declaring
 * `func run` fell through to the label-agnostic simple key, which is
 * first-write-wins. The result: EVERY call in both bodies was attributed to
 * whichever `run` registered first, which collected duplicate edges while its
 * twin collected none. Renaming one method, or moving it to another file, made
 * both resolve — which is what identified the collision as name-keyed and
 * per-file rather than positional.
 *
 * An `extension Foo` wraps the extended type in a `user_type`, which may be
 * qualified (`extension Outer.Inner`) or carry generic arguments
 * (`extension Set<Int>`), so the trailing `type_identifier` is taken — the
 * spelling has to match the owner the structure phase used to build the node id.
 *
 * Both halves delegate rather than re-derive: `findEnclosingTypeDeclaration`
 * (receiver-binding.ts) decides what the enclosing type IS, so a method's owner
 * qualifier and its `self` binding cannot disagree, and `swiftBaseTypeIdentifier`
 * reads the name STRUCTURALLY. An earlier version split the node text on `<` and
 * `.`, which only approximates the tree: generic arguments live in a sibling
 * `type_arguments` node that the walk skips outright.
 */
function swiftEnclosingTypeName(node: SyntaxNode): string | null {
  const typeNode = findEnclosingTypeDeclaration(node);
  if (typeNode === null) return null;
  const nameNode = typeNode.childForFieldName('name');
  if (nameNode === null) return null;
  const tail = swiftBaseTypeIdentifier(nameNode)?.text.trim() ?? '';
  return tail.length > 0 ? tail : null;
}

/** Declaration anchors that carry function-like arity metadata. */
const FUNCTION_DECL_TAGS = ['@declaration.method', '@declaration.constructor'] as const;

const SWIFT_CALLABLE_CAPTURE_OPTIONS = {
  functionNodeTypes: new Set(['function_declaration', 'lambda_literal']),
  callNodeTypes: new Set(['call_expression']),
  parameterListNodeTypes: new Set(['value_arguments']),
  parameterNodeTypes: new Set(['parameter']),
  bindingNodeTypes: new Set(['property_declaration']),
  assignmentNodeTypes: new Set(['assignment']),
  identifierNodeTypes: new Set(['simple_identifier', 'type_identifier']),
  extractFunctionParameters: (node: SyntaxNode) =>
    node.namedChildren.filter(
      (child): child is SyntaxNode => child !== null && child.type === 'parameter',
    ),
  // tree-sitter-swift fields `a ?? b` as `value` / `if_nil` and `c ? a : b` as
  // `if_true` / `if_false`, neither of which the shared field-based branch
  // rule knows, so only the last operand flowed (#3354).
  valueAlternatives: (node: SyntaxNode) => {
    const [first, second] =
      node.type === 'nil_coalescing_expression'
        ? [node.childForFieldName('value'), node.childForFieldName('if_nil')]
        : node.type === 'ternary_expression'
          ? [node.childForFieldName('if_true'), node.childForFieldName('if_false')]
          : [null, null];
    return first !== null && second !== null ? [first, second] : undefined;
  },
} as const;

/** tree-sitter-swift node types that carry arity. */
const FUNCTION_NODE_TYPES = [
  'function_declaration',
  'protocol_function_declaration',
  'init_declaration',
] as const;

/** Function-like nodes eligible for receiver-binding synthesis. */
const RECEIVER_NODE_TYPES = [
  'function_declaration',
  'init_declaration',
  'deinit_declaration',
] as const;

export function emitSwiftScopeCaptures(
  sourceText: string,
  filePath: string,
  cachedTree?: unknown,
): readonly CaptureMatch[] {
  // Reuse the parse phase's cached Tree when available; otherwise parse.
  // `extractParsedFile` already applies `preprocessSource` on this path, but
  // this emitter is also called directly (benchmarks, capture goldens, the
  // scope-capture tripwire), and those callers must see the same program the
  // pipeline does. The transform is idempotent, so applying it twice is a
  // no-op; it is length-preserving, so offsets still index `sourceText`.
  let tree = cachedTree as ReturnType<ReturnType<typeof getSwiftParser>['parse']> | undefined;
  if (tree === undefined) {
    const parseText = preprocessSwiftConditionalDirectives(sourceText);
    tree = parseSourceSafe(getSwiftParser(), parseText, undefined, {
      bufferSize: getTreeSitterBufferSize(parseText),
    });
    recordCacheMiss();
  } else {
    recordCacheHit();
  }

  const rawMatches = getSwiftScopeQuery().matches(tree.rootNode);
  const out: CaptureMatch[] = [];
  // Dedup genuine field reads by span — tree-sitter-swift can match the
  // same navigation_expression twice (stacked nodes with identical spans).
  const seenReadSpans = new Set<string>();

  for (const m of rawMatches) {
    // Group captures by tag. Tree-sitter strips the leading `@`; put it
    // back so the central extractor's prefix lookups work. Keep a
    // parallel tag → node map so anchors resolve via nodeIfType (the
    // captured node IS the node at that range — no findNodeAtRange
    // root-walk, the O(matches × rootChildren) hot path fixed in #1918).
    const grouped: Record<string, Capture> = {};
    const nodeMap: Record<string, SyntaxNode> = {};
    for (const c of m.captures) {
      const tag = '@' + c.name;
      grouped[tag] = nodeToCapture(tag, c.node);
      nodeMap[tag] = c.node;
    }
    if (Object.keys(grouped).length === 0) continue;

    // The grammar gives an additive RHS call the whole binary-expression
    // anchor. Start at its own callee so it cannot share the LHS call identity.
    const additiveCall = grouped['@reference.additive-call'];
    const additiveName = nodeMap['@reference.name'];
    if (additiveCall !== undefined && additiveName !== undefined) {
      const callNode = nodeMap['@reference.additive-call'];
      grouped['@reference.call.free'] = {
        ...additiveCall,
        name: '@reference.call.free',
        text: sourceText.slice(additiveName.startIndex, callNode.endIndex),
        range: {
          ...additiveCall.range,
          startLine: additiveName.startPosition.row + 1,
          startCol: additiveName.startPosition.column,
        },
      };
      nodeMap['@reference.call.free'] = callNode;
      delete grouped['@reference.additive-call'];
    }

    // ── Imports ──────────────────────────────────────────────────────
    if (grouped['@import.statement'] !== undefined) {
      const stmtNode = nodeIfType(nodeMap['@import.statement'], 'import_declaration');
      if (stmtNode !== null) {
        const decomposed = splitSwiftImport(stmtNode);
        if (decomposed !== null) {
          out.push(decomposed);
          continue;
        }
      }
      synthesizeSwiftReceiverChain(grouped, nodeMap['@reference.receiver']);
      out.push(grouped); // defensive fallback
      continue;
    }

    // ── Optional bindings: if-let / guard-let / while-let. Synthesize one
    // binding per clause: a constructor (name → callee; chain-follow
    // resolves the callee to its return type), an annotation, or an alias
    // of a plain optional parameter or of a name an earlier clause typed. ──
    if (grouped['@optional.binding'] !== undefined) {
      const stmtNode = nodeIfType(
        nodeMap['@optional.binding'],
        'if_statement',
        'guard_statement',
        'while_statement',
      );
      if (stmtNode !== null) {
        for (const synth of synthesizeOptionalBindings(stmtNode)) out.push(synth);
      }
      continue;
    }

    // ── Loop variable: `for u in users` binds u to users' element (#4483).
    if (grouped['@loop.binding'] !== undefined) {
      const forNode = nodeIfType(nodeMap['@loop.binding'], 'for_statement');
      const synth = forNode === null ? null : synthesizeForInBinding(forNode);
      if (synth !== null) out.push(synth);
      continue;
    }

    // A local `let`/`var` inside a nested block is confined to that block (#4483).
    const localDecl = nodeIfType(
      nodeMap['@type-binding.annotation'] ?? nodeMap['@type-binding.constructor'],
      'property_declaration',
    );
    if (localDecl !== null) attachBlockExtent(grouped, localDecl);

    // The query deliberately recognizes the compact `lhs = call()` shape;
    // enforce "untyped lhs" here because tree-sitter queries cannot express
    // absence of Swift's sibling type_annotation robustly. A typed declaration
    // remains authoritative and must never enter return-type replay.
    if (grouped['@call-result-assignment.call'] !== undefined) {
      const callNode = nodeIfType(nodeMap['@call-result-assignment.call'], 'call_expression');
      let property = callNode?.parent;
      while (property?.type === 'await_expression' || property?.type === 'try_expression') {
        property = property.parent;
      }
      if (
        property?.type !== 'property_declaration' ||
        property.namedChildren.some((child) => child.type === 'type_annotation')
      ) {
        continue;
      }
      out.push(grouped);
      continue;
    }

    // ── Field accesses: a `navigation_expression` (`obj.field`) is one of
    // three things. Drop it when it's a call's callee (`u.save` in
    // `u.save()` — the @reference.call.member query already covers that).
    // Re-tag it as a write when it's the LHS of an assignment
    // (`obj.field = x`) so a `write` ACCESSES edge emits (mirrors
    // Kotlin/PHP `@reference.write.member`); otherwise keep it as a
    // genuine read (`u.address`) and dedup identical spans. ───────────
    if (grouped['@reference.read.member'] !== undefined) {
      const navNode = nodeIfType(nodeMap['@reference.read.member'], 'navigation_expression');
      if (navNode === null) continue;
      if (isSwiftMemberCallCallee(navNode)) continue;
      if (isSwiftMemberWriteLhs(navNode)) {
        // Re-tag the read anchor as a write. The extractor's anchor
        // classifier reads the capture's `.name` (not the map key —
        // `referenceKindFromAnchor` derives the site kind from
        // `@reference.<kind>`), so we build a FRESH capture whose `.name`
        // is the write tag rather than aliasing the read capture object
        // (which would still classify as a read — a silent no-op). The
        // sibling `@reference.name` / `@reference.receiver` captures carry
        // over unchanged so the field + receiver still resolve. (Mirrors
        // the constructor re-tag below and PHP's write re-tag.)
        const reKeyed: Record<string, Capture> = { ...grouped };
        delete reKeyed['@reference.read.member'];
        reKeyed['@reference.write.member'] = nodeToCapture('@reference.write.member', navNode);
        out.push(reKeyed);
        continue;
      }
      const span = `${navNode.startIndex}-${navNode.endIndex}`;
      if (seenReadSpans.has(span)) continue;
      seenReadSpans.add(span);
      synthesizeSwiftReceiverChain(grouped, nodeMap['@reference.receiver']);
      out.push(grouped);
      continue;
    }

    // ── Extensions: re-key @declaration.extension → @declaration.class
    // with the extended type's bare name so members hoist onto it. ────
    if (grouped['@declaration.extension'] !== undefined) {
      const extNode = nodeIfType(nodeMap['@declaration.extension'], 'class_declaration');
      const reKeyed: Record<string, Capture> = { ...grouped };
      delete reKeyed['@declaration.extension'];
      reKeyed['@declaration.class'] = grouped['@declaration.extension'];
      if (extNode !== null) {
        const nameNode = extNode.childForFieldName('name');
        // For a nested type `extension Foo.Bar`, the name is
        // `(user_type (type_identifier Foo) (type_identifier Bar))`; the
        // EXTENDED type is the trailing identifier `Bar` (lastNamedChild),
        // not `Foo`. For a single `extension Foo`, first === last, so this
        // is unchanged. Members must hoist onto `Bar`, not `Foo`.
        const bare =
          nameNode?.type === 'user_type'
            ? (nameNode.lastNamedChild?.text ?? nameNode.text)
            : (nameNode?.text ?? grouped['@declaration.name']?.text ?? '');
        if (bare !== '') {
          reKeyed['@declaration.name'] = syntheticCapture('@declaration.name', extNode, bare);
        }
      }
      out.push(reKeyed);
      continue;
    }

    // ── `let x = Type.init(...)` — explicit-initializer call. The
    // constructor type-binding query only matches a bare `Type(...)`
    // (simple_identifier callee); the `Type.init(...)` navigation form
    // needs a synthesized `x: Type` binding so a later `x.method()`
    // resolves. Emitted in ADDITION to the normal @declaration.property
    // match, which still flows through to the final push below. ───────
    if (grouped['@declaration.property'] !== undefined) {
      const propNode = nodeIfType(nodeMap['@declaration.property'], 'property_declaration');
      const synth = propNode === null ? null : synthesizeInitCtorBinding(propNode);
      if (synth !== null) out.push(synth);
    }

    // ── init: synthesize @declaration.name = "init" (no name field). ──
    if (
      grouped['@declaration.constructor'] !== undefined &&
      grouped['@declaration.name'] === undefined
    ) {
      const initNode = nodeIfType(nodeMap['@declaration.constructor'], 'init_declaration');
      if (initNode !== null) {
        grouped['@declaration.name'] = syntheticCapture('@declaration.name', initNode, 'init');
      }
    }

    // ── Qualify a method/constructor def with its owning type (#2807). ──
    // Emitted before the `@scope.function` branch below, which pushes and
    // `continue`s; a Swift `function_declaration` matches both patterns.
    if (grouped['@declaration.qualified_name'] === undefined) {
      const ownerTag = FUNCTION_DECL_TAGS.find((t) => grouped[t] !== undefined);
      const declaredName = grouped['@declaration.name']?.text;
      const declNode = ownerTag === undefined ? null : nodeMap[ownerTag];
      if (ownerTag !== undefined && declaredName !== undefined && declNode != null) {
        const owner = swiftEnclosingTypeName(declNode);
        if (owner !== null) {
          grouped['@declaration.qualified_name'] = syntheticCapture(
            '@declaration.qualified_name',
            declNode,
            `${owner}.${declaredName}`,
          );
        }
      }
    }

    // ── @scope.function: arity + receiver + signature bindings. ──────
    if (grouped['@scope.function'] !== undefined) {
      const fnNodeForArity = nodeIfType(
        nodeMap['@scope.function'] ??
          nodeMap['@declaration.method'] ??
          nodeMap['@declaration.constructor'],
        ...FUNCTION_NODE_TYPES,
      );
      if (fnNodeForArity !== null) {
        attachArityMetadata(grouped, fnNodeForArity);
        const returnType = swiftMethodConfig.extractReturnType?.(fnNodeForArity);
        if (returnType !== undefined && returnType !== '') {
          grouped['@declaration.return-type'] = syntheticCapture(
            '@declaration.return-type',
            fnNodeForArity,
            returnType,
          );
        }
      }
      synthesizeSwiftReceiverChain(grouped, nodeMap['@reference.receiver']);
      out.push(grouped);

      const recvNode = nodeIfType(nodeMap['@scope.function'], ...RECEIVER_NODE_TYPES);
      if (recvNode !== null) {
        for (const synth of synthesizeSwiftReceiverBinding(recvNode)) out.push(synth);
      }
      const sigNode = nodeIfType(nodeMap['@scope.function'], ...FUNCTION_NODE_TYPES);
      if (sigNode !== null) {
        for (const synth of synthesizeSwiftSignatureBindings(sigNode)) out.push(synth);
      }
      continue;
    }

    // ── Arity metadata on function-like declarations (non-scope). ────
    const declTag = FUNCTION_DECL_TAGS.find((t) => grouped[t] !== undefined);
    if (declTag !== undefined) {
      const fnNode = nodeIfType(nodeMap[declTag], ...FUNCTION_NODE_TYPES);
      if (fnNode !== null) {
        attachArityMetadata(grouped, fnNode);
        const returnType = swiftMethodConfig.extractReturnType?.(fnNode);
        if (returnType !== undefined && returnType !== '') {
          grouped['@declaration.return-type'] = syntheticCapture(
            '@declaration.return-type',
            fnNode,
            returnType,
          );
        }
      }
    }

    // ── Constructor calls: Swift has no `new`, so `Foo()` is a free call
    // whose callee is a type. Re-tag an UpperCamelCase free-call callee as
    // a constructor reference so the resolver's constructor branch targets
    // the type's Constructor/Class (mirrors how other no-`new` languages
    // classify `Type(...)`). Types are UpperCamelCase by Swift convention;
    // functions are lowerCamelCase — so the first-letter test is a reliable
    // syntactic discriminator with no scope lookup. ──────────────────────
    if (grouped['@reference.call.free'] !== undefined) {
      const calleeName = grouped['@reference.name']?.text ?? '';
      const first = calleeName.charAt(0);
      if (first !== '' && first === first.toUpperCase() && first !== first.toLowerCase()) {
        // Build a fresh capture whose `.name` is the constructor tag — the
        // extractor's anchor classifier reads the capture's `.name`, not the
        // map key, so reusing the free-call capture object would keep
        // classifying it as a free call (silent no-op).
        const callNode = nodeMap['@reference.call.free'];
        grouped['@reference.call.constructor'] = nodeToCapture(
          '@reference.call.constructor',
          callNode,
        );
        nodeMap['@reference.call.constructor'] = callNode;
        delete grouped['@reference.call.free'];
      }
    }

    // ── @reference.arity on call sites. ──────────────────────────────
    const callTag = (
      ['@reference.call.free', '@reference.call.member', '@reference.call.constructor'] as const
    ).find((t) => grouped[t] !== undefined);
    if (callTag !== undefined && grouped['@reference.arity'] === undefined) {
      const callNode = nodeIfType(nodeMap[callTag], 'call_expression');
      if (callNode !== null) {
        grouped['@reference.arity'] = syntheticCapture(
          '@reference.arity',
          callNode,
          String(countCallArguments(callNode)),
        );
      }
    }

    synthesizeSwiftReceiverChain(grouped, nodeMap['@reference.receiver']);
    out.push(grouped);
  }

  // ── Emit inheritance references for scope-resolution EXTENDS / IMPLEMENTS ──
  // Walk every class/struct/enum/actor/extension and protocol declaration's
  // inheritance specifiers and synthesize `@reference.inherits` captures so
  // the registry-primary path emits EXTENDS / IMPLEMENTS (mirrors C++ /
  // C# / Java). Without this, Swift inheritance edges came only from the
  // legacy heritage-capture leg (removed in #942), which the worker pipeline
  // drops for registry-primary languages (issue #1951).
  out.push(...synthesizeSwiftInheritanceReferences(tree.rootNode));
  out.push(...synthesizeCallableFlowCaptures(tree.rootNode, SWIFT_CALLABLE_CAPTURE_OPTIONS));
  // What this file declares and uses, for narrowing persisted `import` edges.
  // A side effect read back by `collectSwiftCaptureSideChannel`; captures
  // unchanged.
  recordSwiftNameFacts(filePath, tree.rootNode);

  return out;
}

/**
 * Synthesize `@reference.inherits` captures from Swift inheritance
 * specifiers so the registry-primary scope-resolution path emits
 * EXTENDS / IMPLEMENTS edges (mirrors `synthesizeCsharpInheritanceReferences`
 * / `emitCppInheritanceCaptures`). Without this, Swift inheritance edges came
 * only from the legacy heritage-capture leg (removed in #942), dropped for
 * registry-primary languages in the worker pipeline (issue #1951).
 *
 * Scope matches the legacy SWIFT_QUERIES heritage blocks exactly: a
 * `class_declaration` (class / struct / enum / actor / extension all share
 * this node) or a `protocol_declaration`, each with an
 * `(inheritance_specifier inherits_from: (user_type (type_identifier)))`.
 * The EXTENDS-vs-IMPLEMENTS split is decided downstream from the resolved
 * target's symbol kind (`preEmitInheritanceEdges` → Interface = IMPLEMENTS,
 * else EXTENDS), so every base is emitted with the same `inherits` kind here.
 * The base lookup name is normalized to its bare simple identifier
 * (`SomeProtocol<T>` → `SomeProtocol`, `Outer.Inner` → `Inner`) to match the
 * V1 simple-name `findClassBindingInScope` contract.
 */
function synthesizeSwiftInheritanceReferences(root: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  walkNamedTree(root, (node) => {
    if (node.type !== 'class_declaration' && node.type !== 'protocol_declaration') return;
    for (let i = 0; i < node.namedChildCount; i++) {
      const child = node.namedChild(i);
      if (child === null || child.type !== 'inheritance_specifier') continue;
      const inheritsFrom = child.childForFieldName('inherits_from') ?? child.firstNamedChild;
      if (inheritsFrom === null) continue;
      const nameNode = swiftBaseTypeIdentifier(inheritsFrom);
      if (nameNode === null) continue;
      out.push({
        '@reference.inherits': nodeToCapture('@reference.inherits', child),
        '@reference.name': nodeToCapture('@reference.name', nameNode),
      });
    }
  });
  return out;
}

/** Normalize an `inherits_from` node to its bare simple identifier node.
 *  Only a `user_type`-shaped base contributes an edge; its trailing
 *  `type_identifier` (the actual base — see `swiftQualifiedBaseTail`) is
 *  returned. Returns null for any other base shape (e.g. a tuple /
 *  function-type conformance), so no edge is synthesized — matching the legacy
 *  query's `user_type` gate. */
function swiftBaseTypeIdentifier(inheritsFrom: SyntaxNode): SyntaxNode | null {
  if (inheritsFrom.type === 'type_identifier') return inheritsFrom;
  if (inheritsFrom.type !== 'user_type') return null;
  return swiftQualifiedBaseTail(inheritsFrom);
}

/** Pre-order walk over named children (mirrors C#'s `visit`). */
/** Synthesize a type binding for EACH clause of an if-let / guard-let /
 *  while-let optional binding:
 *    `if let u = getUser()` → `@type-binding.constructor` `u: getUser`
 *      (chain-follow resolves the callee → its return type)
 *    `if let u: User = find()` → `@type-binding.annotation` `u: User`
 *    `if let u = maybe` (`maybe: Address?`, a parameter of a plain named type
 *      that no earlier clause rebound) → `@type-binding.alias` `u: maybe`
 *    `if let a = makeA(), let b = a` → `b` also takes a name an earlier
 *      clause typed (`@type-binding.alias`; a guard reuses that clause's own
 *      type source, see below)
 *
 *  The statement has a FLAT child list (verified, tree-sitter-swift 0.7.1):
 *  each clause is `value_binding_pattern` · `simple_identifier` (the bound
 *  name) · optional `type_annotation` · `=` · value, where value is a
 *  `call_expression` directly, an `await_expression` / `try_expression`
 *  wrapping one, or a name. NOTE: every bound name carries the
 *  `bound_identifier` field, but `childForFieldName` returns only the FIRST —
 *  so we walk the children in order instead.
 *
 *  A clause with any other value (a member call, an optional chain) binds
 *  nothing, WITHOUT consuming the following clause's value. `if_statement`,
 *  `while_statement` and `guard_statement` share this shape and differ only
 *  in where the bound names are visible (see below). */
function synthesizeOptionalBindings(stmtNode: SyntaxNode): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  // Where each binding is visible (#4483). An if-let or while-let name is
  // bound after its own clause, through the later clauses and the body, never
  // in the `else` branch or after the statement: the anchor runs to the end of
  // the clause and the extent to the body's closing `}`. A guard-let name is
  // bound after its own clause through the guard's later conditions, then
  // again after the whole guard (never in its `else`, which may read the outer
  // name), to the end of the block that holds the guard.
  const isGuard = stmtNode.type === 'guard_statement';
  const confinement: Record<string, Capture> = {};
  // The last condition of a guard: a binding followed by more conditions also
  // owns its name from the end of its clause to here.
  const conditionsEnd = isGuard ? guardConditionsEnd(stmtNode) : null;
  const push = (
    tag: string,
    name: SyntaxNode,
    type: Capture,
    value: SyntaxNode,
    anchor: Capture,
  ): void => {
    const binding = {
      '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
      '@type-binding.type': type,
    };
    out.push({ [tag]: anchor, ...binding, ...confinement });
    if (conditionsEnd !== null && value.endIndex < conditionsEnd.endIndex) {
      out.push({
        [tag]: spanCapture(tag, stmtNode, value),
        ...binding,
        '@type-binding.extent': spanCapture('@type-binding.extent', stmtNode, conditionsEnd),
      });
    }
  };
  if (isGuard) {
    attachBlockExtent(confinement, stmtNode);
  } else {
    // An empty or comment-only body has no `statements` node, but still has
    // its braces. A binding is never emitted without its body's extent.
    const bodyEnd = bodyClosingBrace(stmtNode);
    if (bodyEnd === null) return out;
    confinement['@type-binding.extent'] = spanCapture('@type-binding.extent', stmtNode, bodyEnd);
  }

  // State machine over the flat clause list. `pendingName` is the bound
  // name of the clause currently awaiting its value; `awaitingName` is set
  // right after a `value_binding_pattern` so the next `simple_identifier`
  // is taken as the name (not as a value). `pendingType` is the clause's
  // written type (`let u: User = …`), which binds it whatever its value.
  let pendingName: SyntaxNode | null = null;
  let pendingType: SyntaxNode | null = null;
  let awaitingName = false;
  // Names bound by earlier clauses of this statement, and the binding of
  // those that were typed: a guard alias of one reuses it, since a guard
  // binding starts after the whole guard and cannot read the earlier clause.
  const boundEarlier = new Set<string>();
  const typedEarlier = new Map<string, { readonly tag: string; readonly type: SyntaxNode }>();

  for (let i = 0; i < stmtNode.childCount; i++) {
    const child = stmtNode.child(i);
    if (child === null) continue;

    // The clause list ends at the body / else / statements.
    if (child.type === 'statements' || child.type === '{' || child.text === 'else') break;

    if (child.type === 'value_binding_pattern') {
      // A new clause begins; any prior clause whose value never arrived was
      // a non-call clause — drop it without consuming this one.
      pendingName = null;
      pendingType = null;
      awaitingName = true;
      continue;
    }

    if (awaitingName) {
      if (child.type === 'simple_identifier') {
        pendingName = child;
        awaitingName = false;
      }
      continue;
    }

    if (pendingName === null) continue;
    if (child.text === '=' || child.text === ',') continue;
    if (child.type === 'type_annotation') {
      pendingType = child.childForFieldName('name') ?? child.lastNamedChild;
      continue;
    }

    // First non-`=` node after the name (and its written type) is the clause
    // value. Take a binding when the clause has a written type, when the value
    // is a call (the callee's return type), or when it is an optional
    // parameter of a plain named type (`if let u = maybe` with
    // `maybe: Address?`) or a name an earlier clause typed; clear pendingName
    // either way so an untyped clause doesn't steal the next clause's value.
    const callee = optionalBindingCallee(child);
    const earlier =
      isGuard && child.type === 'simple_identifier' && child.text !== pendingName.text
        ? typedEarlier.get(child.text)
        : undefined;
    if (pendingType !== null) {
      // `if let u: User = find()`: the written type, whatever the value. Like
      // a call clause, the value still reads any outer name it shadows.
      const tag = '@type-binding.annotation';
      typedEarlier.set(pendingName.text, { tag, type: pendingType });
      push(
        tag,
        pendingName,
        syntheticCapture('@type-binding.type', pendingType, pendingType.text),
        child,
        isGuard ? nodeToCapture(tag, stmtNode) : spanCapture(tag, stmtNode, child),
      );
    } else if (earlier !== undefined) {
      // `guard let a = f(), let u = a`: `u` takes `a`'s own type source.
      push(
        earlier.tag,
        pendingName,
        syntheticCapture('@type-binding.type', earlier.type, earlier.type.text),
        child,
        nodeToCapture(earlier.tag, stmtNode),
      );
      typedEarlier.set(pendingName.text, earlier);
    } else if (callee !== null) {
      const tag = '@type-binding.constructor';
      typedEarlier.set(pendingName.text, { tag, type: callee });
      push(
        tag,
        pendingName,
        syntheticCapture('@type-binding.type', callee, callee.text),
        child,
        isGuard ? nodeToCapture(tag, stmtNode) : spanCapture(tag, stmtNode, child),
      );
    } else if (
      child.type === 'simple_identifier' &&
      child.text !== pendingName.text &&
      // An if-let clause may also alias any name an earlier clause typed
      // (`if let user = f(), let alias = user`).
      ((!isGuard && typedEarlier.has(child.text)) ||
        // A parameter alias only while no earlier clause has rebound the
        // name: an untyped rebinding (`if let a = o.f(), let u = a`) must not
        // let the parameter's type through.
        (isPlainOptionalParameter(stmtNode, child.text) && !boundEarlier.has(child.text)))
    ) {
      // An if-let alias is anchored on its own value, so the aliased name is
      // looked up there: after any earlier clause that rebinds it
      // (`if let a = f(), let u = a`). A guard-let binding starts after the
      // whole guard; a guard alias of an earlier typed clause is handled
      // above, and one of an untyped clause declines.
      const tag = '@type-binding.alias';
      typedEarlier.set(pendingName.text, { tag, type: child });
      push(
        tag,
        pendingName,
        syntheticCapture('@type-binding.type', child, child.text),
        child,
        isGuard ? nodeToCapture(tag, stmtNode) : nodeToCapture(tag, child),
      );
    } else {
      // An untyped clause hides any earlier typed clause of the same name.
      typedEarlier.delete(pendingName.text);
    }
    // `let a = a` unwraps one optional layer of a not-yet-rebound parameter
    // (`a: User??`). The parameter's fact already names the unwrapped type,
    // so a later `let u = a` may still alias it.
    const selfUnwrap =
      pendingType === null &&
      child.type === 'simple_identifier' &&
      child.text === pendingName.text &&
      !boundEarlier.has(child.text) &&
      isPlainOptionalParameter(stmtNode, child.text);
    if (!selfUnwrap) boundEarlier.add(pendingName.text);
    pendingName = null;
    pendingType = null;
  }

  return out;
}

/** The last condition of a `guard` statement: the node just before its `else`. */
function guardConditionsEnd(guard: SyntaxNode): SyntaxNode | null {
  for (const child of guard.children) if (child.type === 'else') return child.previousSibling;
  return null;
}

/** The `}` closing the body of an `if` / `while` statement: the first block's, before any `else`. */
function bodyClosingBrace(stmt: SyntaxNode): SyntaxNode | null {
  let open = false;
  for (const child of stmt.children) {
    if (child.type === '{') open = true;
    else if (open && child.type === '}') return child;
  }
  return null;
}

/** Resolve an optional-binding clause VALUE node to its call callee
 *  (`simple_identifier`), unwrapping a single `await`/`try` layer. Returns
 *  null when the value isn't a bare-identifier call (e.g. `optionalVar`,
 *  handled as an alias, or `obj.method()` — which must NOT bind to `obj`). */
function optionalBindingCallee(value: SyntaxNode): SyntaxNode | null {
  let call: SyntaxNode | null = null;
  if (value.type === 'call_expression') {
    call = value;
  } else if (value.type === 'await_expression' || value.type === 'try_expression') {
    for (let j = 0; j < value.namedChildCount; j++) {
      const inner = value.namedChild(j);
      if (inner !== null && inner.type === 'call_expression') {
        call = inner;
        break;
      }
    }
  }
  if (call === null) return null;
  const callee = call.namedChild(0);
  return callee !== null && callee.type === 'simple_identifier' ? callee : null;
}

/** Synthesize a `@type-binding.constructor` for `let x = Type.init(...)`.
 *  The property's `value:` is a call_expression whose callee is a
 *  navigation_expression `Type.init`; bind `x` to the navigation target
 *  `Type` (the explicit-initializer form of `let x = Type(...)`). Returns
 *  null for any other value shape (e.g. `let x = obj.method()`, which must
 *  NOT bind x to `obj`). */
function synthesizeInitCtorBinding(propNode: SyntaxNode): CaptureMatch | null {
  const namePattern = propNode.childForFieldName('name');
  const nameNode = namePattern?.childForFieldName('bound_identifier') ?? null;
  if (nameNode === null) return null;

  const value = propNode.childForFieldName('value');
  if (value === null || value.type !== 'call_expression') return null;

  const callee = value.namedChild(0);
  if (callee === null || callee.type !== 'navigation_expression') return null;

  const target = callee.childForFieldName('target');
  const suffix = callee.childForFieldName('suffix');
  const member = suffix?.childForFieldName('suffix') ?? null;
  if (
    target === null ||
    target.type !== 'simple_identifier' ||
    member === null ||
    member.text !== 'init'
  ) {
    return null;
  }

  const m: Record<string, Capture> = {
    '@type-binding.constructor': nodeToCapture('@type-binding.constructor', propNode),
    '@type-binding.name': syntheticCapture('@type-binding.name', nameNode, nameNode.text),
    '@type-binding.type': syntheticCapture('@type-binding.type', target, target.text),
  };
  attachBlockExtent(m, propNode);
  return m;
}

/**
 * Confine a declaration to the nested block that holds it (#4483). A `let` in
 * an `if` / loop / `do` / `switch` case body is visible only to the end of that
 * `statements` block, but Swift has no block scope here, so a declaration that
 * reuses a parameter's name would otherwise own it to the end of the function.
 * Declarations directly in a function body need no extent: they own the name
 * to the end of the scope already.
 *
 * The extent is the block with its braces (or the `case` / closure holding a
 * body that has none): a `statements` node spans exactly its statements, so
 * for a block's only statement it would equal the declaration itself.
 */
function attachBlockExtent(match: Record<string, Capture>, declNode: SyntaxNode): void {
  const block = declNode.parent;
  if (block?.type !== 'statements' || block.parent?.type === 'function_body') return;
  const open = block.previousSibling;
  const close = block.nextSibling;
  match['@type-binding.extent'] =
    open?.type === '{' && close?.type === '}'
      ? spanCapture('@type-binding.extent', open, close)
      : nodeToCapture('@type-binding.extent', block.parent ?? block);
}

/** A capture from the start of `first` to the end of `last`, a descendant or later sibling of it. */
function spanCapture(name: string, first: SyntaxNode, last: SyntaxNode): Capture {
  const { range } = nodeToCapture(name, first);
  const holder = last.endIndex <= first.endIndex ? first : (first.parent ?? first);
  return {
    name,
    range: { ...range, endLine: last.endPosition.row + 1, endCol: last.endPosition.column },
    text: holder.text.slice(
      first.startIndex - holder.startIndex,
      last.endIndex - holder.startIndex,
    ),
  };
}

/**
 * Synthesize the loop variable binding of `for u in users` (#4483): `u` holds
 * what iterating `users` yields, the element of its written type (`[User]`,
 * `inout [User]` and `Array<User>` yield `User`, `[[User]]` yields `[User]`),
 * or the written type of `for u: User in users`. The binding is that type,
 * never an alias of the collection: the collection's own binding is the
 * collection, and an alias would read it at the loop, where a nearer
 * declaration may hide it. Only a plain `u` / `var u` pattern binds; tuples and
 * `case` patterns decline, as does any other iterable (`loopVariableType`).
 *
 * The anchor runs from `for` to the end of the collection and the
 * `@type-binding.extent` is the whole loop, so a variable reusing a
 * parameter's name owns it after the collection (its `where` clause and body)
 * to the loop's end, and the parameter's type is back after. The collection
 * still reads the outer name: `for users in users` iterates the parameter.
 */
function synthesizeForInBinding(forNode: SyntaxNode): CaptureMatch | null {
  const name = plainLoopVariable(forNode);
  const type = name === null ? undefined : loopVariableType(forNode);
  if (name === null || type === undefined) return null;
  const tag = '@type-binding.annotation';
  const collection = forNode.childForFieldName('collection');
  return {
    [tag]:
      collection === null ? nodeToCapture(tag, forNode) : spanCapture(tag, forNode, collection),
    '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
    '@type-binding.type': syntheticCapture(
      '@type-binding.type',
      loopAnnotation(forNode) ?? collection ?? forNode,
      type,
    ),
    '@type-binding.extent': nodeToCapture('@type-binding.extent', forNode),
  };
}

/** The variable of a plain `for u` / `for var u` loop; `null` for a tuple or `case` pattern. */
function plainLoopVariable(forNode: SyntaxNode): SyntaxNode | null {
  const item = forNode.childForFieldName('item');
  const name = item?.childForFieldName('bound_identifier') ?? null;
  if (item == null || name === null) return null;
  const plain =
    item.namedChildCount === 1 ||
    (item.namedChildCount === 2 && item.namedChild(0)?.text === 'var');
  return plain ? name : null;
}

/** The written type of `for u: User in …`. */
function loopAnnotation(forNode: SyntaxNode): SyntaxNode | undefined {
  return forNode.namedChildren
    .find((child) => child.type === 'type_annotation')
    ?.namedChildren.find((child) => child.type === 'user_type');
}

/**
 * The written type a plain `for` loop variable holds: its annotation, else
 * what iterating its collection yields, when the collection is a name whose
 * written type is known where the loop reads it (`writtenTypeAt`).
 */
function loopVariableType(forNode: SyntaxNode): string | undefined {
  if (plainLoopVariable(forNode) === null) return undefined;
  const annotated = loopAnnotation(forNode);
  if (annotated !== undefined) return annotated.text;
  const collection = forNode.childForFieldName('collection');
  if (collection?.type !== 'simple_identifier') return undefined;
  return iterationElement(writtenTypeAt(forNode, collection.text));
}

/** Function-like nodes whose parameters a loop in their body can iterate. */
const SWIFT_PARAMETER_OWNERS = new Set([
  'function_declaration',
  'init_declaration',
  'subscript_declaration',
]);

/**
 * The written type of `name` where `node` reads it: a parameter's spelling
 * (`[User]`), or a plain loop variable's (`loopVariableType`), read through
 * nested functions. A closure capture-list rebinding of a plain name
 * (`[xs = admins]`) is followed to that name. A capture's value is evaluated
 * where the closure is created, so the walk goes on from the closure outward:
 * nothing the closure declares (a parameter, a body local, an inner closure's
 * parameter) hides it. `undefined` when a capture rebinds the name to any
 * other expression, or a nearer declaration hides it (`shadowsAt`).
 */
function writtenTypeAt(node: SyntaxNode, name: string): string | undefined {
  let child = node;
  for (let owner = node.parent; owner !== null; child = owner, owner = owner.parent) {
    if (SWIFT_PARAMETER_OWNERS.has(owner.type)) {
      const spelling = parameterSpelling(owner, name);
      if (spelling !== null) return spelling;
      // A nested function reads the names around it.
      if (owner.type !== 'function_declaration') return undefined;
      continue;
    }
    if (SWIFT_TYPE_DECLARATIONS.has(owner.type)) return undefined;
    if (owner.type === 'lambda_literal') {
      const item = captureRebinding(owner, name);
      if (item === undefined) {
        if (closureParameterDeclares(owner, name)) return undefined;
        continue;
      }
      // `[xs = admins]`; a self-capture (`[xs = xs]`) keeps following `xs`.
      const value = item.namedChildren[item.namedChildCount - 1];
      if (item.namedChildCount < 2 || value?.type !== 'simple_identifier') return undefined;
      name = value.text;
      continue;
    }
    if (
      owner.type === 'for_statement' &&
      child.type === 'statements' &&
      patternBinds(owner.childForFieldName('item'), name, true)
    )
      return loopVariableType(owner);
    if (shadowsAt(owner, child, name)) return undefined;
  }
  return undefined;
}

/**
 * Generic containers whose binding normalization strips to their element
 * (`Set<User>` → `User`), so an element written as one would be typed as its
 * own element.
 */
const SWIFT_STRIPPED_CONTAINERS = new Set(['Set', 'ContiguousArray', 'ArraySlice']);

/** `Array<T>`, optionally `Swift.`-qualified: its `T`. */
const SWIFT_GENERIC_ARRAY = /^(?:Swift\.)?Array<(.+)>$/;

/**
 * What iterating a value of written type `written` yields, as a written type:
 * the element of array sugar or of `Array<T>` (`[[User]]` and `[Array<User>]`
 * yield `[User]`). An element written as a plain named type (`User`,
 * `Models.User`, `User?`), an array, or a generic other than an unordered or
 * sliced container (`Box<User>`) is kept; any other spelling, an optional or a
 * dictionary collection, and a custom `Sequence` decline.
 */
function iterationElement(written: string | undefined): string | undefined {
  if (written === undefined) return undefined;
  const element = arrayElement(written.trim());
  if (element === undefined || element.includes(':')) return undefined;
  const generic = SWIFT_GENERIC_ARRAY.exec(element);
  if (generic !== null && balanced(generic[1])) return `[${generic[1].trim()}]`;
  if (SWIFT_PLAIN_OPTIONAL.test(element) || arrayElement(element) !== undefined) return element;
  const base = /^([A-Za-z_][\w.]*)<.*>[?!]*$/.exec(element)?.[1];
  if (base === undefined || !balanced(element)) return undefined;
  return SWIFT_STRIPPED_CONTAINERS.has(base.slice(base.lastIndexOf('.') + 1)) ? undefined : element;
}

/** The element of an array written as sugar (`[User]`) or as `Array<User>`. */
function arrayElement(text: string): string | undefined {
  if (text.startsWith('[') && text.endsWith(']')) {
    const inner = text.slice(1, -1);
    return balanced(inner) ? inner.trim() : undefined;
  }
  const generic = SWIFT_GENERIC_ARRAY.exec(text);
  return generic !== null && balanced(generic[1]) ? generic[1].trim() : undefined;
}

/**
 * Do the brackets of `text` pair up, never closing more than are open? A
 * function type's `->` closes one too many, so an array of closures declines.
 */
function balanced(text: string): boolean {
  let depth = 0;
  for (const ch of text) {
    if (ch === '[' || ch === '<' || ch === '(') depth++;
    else if ((ch === ']' || ch === '>' || ch === ')') && --depth < 0) return false;
  }
  return depth === 0;
}

/** A plain named type, optionally `?` / `!`, nested (`Address?`, `Models.User!`, `User??`). */
const SWIFT_PLAIN_OPTIONAL = /^[A-Za-z_][\w.]*[?!]*$/;

/**
 * Is `name` a parameter of the function enclosing `node`, written as a plain
 * named type? Only then is its binding the type an `if let` unwraps to, for
 * each optional layer: an array, dictionary or generic parameter's binding is
 * its stripped element or base type, never the value's.
 */
function isPlainOptionalParameter(node: SyntaxNode, name: string): boolean {
  const written = writtenParameterType(node, name);
  return written !== undefined && SWIFT_PLAIN_OPTIONAL.test(written);
}

/**
 * The written type of parameter `name` as seen from `node`: the parameter of
 * the nearest enclosing function that has one, read through nested functions,
 * unless a nearer declaration of the same name hides it (`shadowsAt`).
 */
function writtenParameterType(node: SyntaxNode, name: string): string | undefined {
  let child = node;
  for (let owner = node.parent; owner !== null; child = owner, owner = owner.parent) {
    if (SWIFT_PARAMETER_OWNERS.has(owner.type)) {
      const spelling = parameterSpelling(owner, name);
      if (spelling !== null) return spelling;
      // A nested function reads the parameters of the function around it.
      if (owner.type !== 'function_declaration') return undefined;
      continue;
    }
    if (SWIFT_TYPE_DECLARATIONS.has(owner.type)) return undefined;
    if (shadowsAt(owner, child, name)) return undefined;
  }
  return undefined;
}

/**
 * The source spelling of parameter `name` of function-like `owner`, without
 * `inout` (`[User]`, not the simplified `User`); `undefined` when it has no
 * written type, `null` when `owner` has no such parameter.
 */
function parameterSpelling(owner: SyntaxNode, name: string): string | undefined | null {
  const parameter = swiftMethodConfig
    .extractParameters?.(owner)
    ?.find((candidate) => candidate.name === name);
  if (parameter === undefined) return null;
  return (parameter.rawType ?? parameter.type)?.replace(/^inout\s+/, '').trim();
}

/** Declarations whose members do not see an enclosing function's parameters. */
const SWIFT_TYPE_DECLARATIONS = new Set(['class_declaration', 'protocol_declaration']);

/**
 * Does a declaration owned by `owner` hide `name` at its child `child`? A
 * closure parameter or a capture of another value; an earlier `let` / `var` /
 * `guard let` in the same block; or the binding of the `for`, `if let`
 * (then-branch only), `while let`, `case let` or `catch` whose body `child` is.
 */
function shadowsAt(owner: SyntaxNode, child: SyntaxNode, name: string): boolean {
  if (owner.type === 'lambda_literal') return closureDeclares(owner, name);
  if (owner.type === 'statements') {
    const first = blockDeclarations(owner).get(name);
    return first !== undefined && first < child.startIndex;
  }
  if (child.type !== 'statements') return false;
  switch (owner.type) {
    case 'for_statement':
      return patternBinds(owner.childForFieldName('item'), name, true);
    case 'if_statement':
      // The else branch (a `statements` after `else`) still sees the outer name.
      return !followsElse(child) && headerBinds(owner, name);
    case 'while_statement':
      return headerBinds(owner, name);
    case 'switch_entry':
      return owner.namedChildren.some(
        (entry) => entry.type === 'switch_pattern' && patternBinds(entry, name, false),
      );
    case 'catch_block': {
      // A bare `catch` binds `error`.
      const error = owner.childForFieldName('error');
      return error === null ? name === 'error' : patternBinds(error, name, false);
    }
    default:
      return false;
  }
}

/** Is `node` after an `else` among its siblings (an if statement's else branch)? */
function followsElse(node: SyntaxNode): boolean {
  for (let sibling = node.previousSibling; sibling; sibling = sibling.previousSibling)
    if (sibling.type === 'else') return true;
  return false;
}

/**
 * Per tree, per `statements` block: each name a statement of the block declares
 * for the statements after it (`let`, `var`, `guard let`), mapped to where the
 * first such statement starts. Built once per block, so checking every loop and
 * optional binding of a long block against what precedes it stays linear.
 */
const blockDeclarationsByTree = new WeakMap<object, Map<number, ReadonlyMap<string, number>>>();

function blockDeclarations(block: SyntaxNode): ReadonlyMap<string, number> {
  let byBlock = blockDeclarationsByTree.get(block.tree);
  if (byBlock === undefined) blockDeclarationsByTree.set(block.tree, (byBlock = new Map()));
  let first = byBlock.get(block.id);
  if (first === undefined) {
    const names = new Map<string, number>();
    for (const stmt of block.namedChildren)
      for (const name of namesDeclaredAfter(stmt))
        if (!names.has(name)) names.set(name, stmt.startIndex);
    byBlock.set(block.id, (first = names));
  }
  return first;
}

/** The names statement `stmt` declares for the statements after it (`let`, `var`, `guard let`). */
function namesDeclaredAfter(stmt: SyntaxNode): readonly string[] {
  if (stmt.type === 'property_declaration')
    return stmt.childrenForFieldName('name').flatMap((pattern) => patternBoundNames(pattern, true));
  if (stmt.type === 'guard_statement') return headerBoundNames(stmt);
  return [];
}

/** Does the condition list of an `if` / `guard` / `while` statement bind `name`? */
function headerBinds(stmt: SyntaxNode, name: string): boolean {
  return headerBoundNames(stmt).includes(name);
}

/** The names the condition list of an `if` / `guard` / `while` statement binds. */
function headerBoundNames(stmt: SyntaxNode): string[] {
  return [
    ...stmt.childrenForFieldName('bound_identifier').map((id) => id.text),
    ...stmt.namedChildren
      .filter((child) => child.type === 'pattern')
      .flatMap((child) => patternBoundNames(child, false)),
  ];
}

/** Does `pattern` bind `name` (`patternBoundNames`)? */
function patternBinds(pattern: SyntaxNode | null, name: string, implicit: boolean): boolean {
  return patternBoundNames(pattern, implicit).includes(name);
}

/**
 * The names `pattern` binds: always through a `bound_identifier`. Where the
 * pattern binds without `let` (a `for` item, a `let` declaration's tuple),
 * also through a bare name, but never an enum case (`.user(let n)`).
 */
function patternBoundNames(pattern: SyntaxNode | null, implicit: boolean): string[] {
  if (pattern === null) return [];
  return pattern
    .descendantsOfType('simple_identifier')
    .filter((id) => {
      const parent = id.parent;
      if (parent === null) return false;
      if (parent.childrenForFieldName('bound_identifier').some((bound) => bound.id === id.id))
        return true;
      return implicit && parent.type === 'pattern' && id.previousSibling?.type !== '.';
    })
    .map((id) => id.text);
}

/** The capture-list item of closure `lambda` that rebinds `name` (`[name = value]`). */
function captureRebinding(lambda: SyntaxNode, name: string): SyntaxNode | undefined {
  return lambda.namedChildren
    .find((child) => child.type === 'capture_list')
    ?.namedChildren.find(
      (item) =>
        item.type === 'capture_list_item' &&
        item.children.some((child) => child.type === '=') &&
        item.namedChildren.find((child) => child.type === 'simple_identifier')?.text === name,
    );
}

/**
 * Does closure `lambda` bind `name` to a new value: as a parameter
 * (`{ (xs: Repo) in }`, `{ xs in }`) or in its capture list
 * (`{ [xs = other] in }`)? A capture of the name itself (`[xs = xs]`) keeps
 * the outer value, so it does not.
 */
function closureDeclares(lambda: SyntaxNode, name: string): boolean {
  const item = captureRebinding(lambda, name);
  if (item !== undefined) {
    const value = item.namedChildren[item.namedChildCount - 1];
    const selfCapture =
      value?.type === 'simple_identifier' && item.namedChildCount > 1 && value.text === name;
    if (!selfCapture) return true;
  }
  return closureParameterDeclares(lambda, name);
}

/** Is `name` a parameter of closure `lambda` (`{ (xs: Repo) in }`, `{ xs in }`)? */
function closureParameterDeclares(lambda: SyntaxNode, name: string): boolean {
  const signature = lambda.namedChildren.find((child) => child.type === 'lambda_function_type');
  if (signature === undefined) return false;
  return signature
    .descendantsOfType('lambda_parameter')
    .some((parameter) =>
      parameter.namedChildren.some(
        (child) => child.type === 'simple_identifier' && child.text === name,
      ),
    );
}

/** Is this navigation_expression the callee of a call (`a.b` in `a.b()`)?
 *  That is a member call, already captured by @reference.call.member, so
 *  the read.member emission must be dropped. */
function isSwiftMemberCallCallee(navNode: SyntaxNode): boolean {
  return navNode.parent?.type === 'call_expression';
}

/** Is this navigation_expression the LHS of an assignment (`a.b = …` — a
 *  field write)? tree-sitter-swift wraps the assignment target in a
 *  `directly_assignable_expression`, so the write discriminator is the
 *  GRANDPARENT `assignment` reached via that wrapper — NOT a direct
 *  `parent.type === 'assignment'` (which never matches; the old guard was
 *  dead). The inner `obj.a` of `obj.a.b = x` has parent
 *  `navigation_expression` (the outer access), so it is correctly NOT a
 *  write — only the outermost nav under `directly_assignable_expression`
 *  is the write target. */
function isSwiftMemberWriteLhs(navNode: SyntaxNode): boolean {
  const parent = navNode.parent;
  if (parent === null || parent.type !== 'directly_assignable_expression') return false;
  return parent.parent?.type === 'assignment';
}

/** Attach @declaration.parameter-count / required-parameter-count /
 *  parameter-types synthesized from a function-like node. */
function attachArityMetadata(grouped: Record<string, Capture>, fnNode: SyntaxNode): void {
  const arity = computeSwiftArityMetadata(fnNode);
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
  if (arity.parameterTypes !== undefined) {
    grouped['@declaration.parameter-types'] = syntheticCapture(
      '@declaration.parameter-types',
      fnNode,
      JSON.stringify(arity.parameterTypes),
    );
  }
}

/** Count call arguments: the `value_argument` named children of the
 *  call's `call_suffix > value_arguments`. */
function countCallArguments(callNode: SyntaxNode): number {
  for (let i = 0; i < callNode.namedChildCount; i++) {
    const child = callNode.namedChild(i);
    if (child === null || child.type !== 'call_suffix') continue;
    for (let j = 0; j < child.namedChildCount; j++) {
      const va = child.namedChild(j);
      if (va === null || va.type !== 'value_arguments') continue;
      let n = 0;
      for (let k = 0; k < va.namedChildCount; k++) {
        const arg = va.namedChild(k);
        if (arg !== null && arg.type === 'value_argument') n++;
      }
      return n;
    }
  }
  return 0;
}
