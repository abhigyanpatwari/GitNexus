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
import { collectSwiftWrapperFacts } from './wrapper-facts.js';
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
  sourceMeta?: { readonly originalText?: string },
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
      if (forNode !== null) out.push(...synthesizeForInBindings(forNode));
      continue;
    }

    // ── Pattern bindings: a `switch` case, a `catch` clause, a closure's
    // parameters and captures, a tuple `let`; each owns its names over a span.
    const patternSite =
      nodeIfType(nodeMap['@case.binding'], 'switch_entry') ??
      nodeIfType(nodeMap['@catch.binding'], 'catch_block') ??
      nodeIfType(nodeMap['@closure.binding'], 'lambda_literal') ??
      nodeIfType(nodeMap['@tuple.binding'], 'property_declaration');
    if (patternSite !== null) {
      out.push(...synthesizePatternSiteBindings(patternSite));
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
      const lhs = nodeMap['@call-result-assignment.lhs'];
      const owner =
        callNode == null || lhs === undefined
          ? null
          : synthesizeCallResultOwner(property, callNode, lhs);
      if (owner !== null) out.push(owner);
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
  const wrappers = collectSwiftWrapperFacts(
    tree.rootNode,
    filePath,
    out,
    sourceMeta?.originalText ?? sourceText,
  );
  out.push(...synthesizeCallableFlowCaptures(tree.rootNode, SWIFT_CALLABLE_CAPTURE_OPTIONS));
  // What this file declares and uses, for narrowing persisted `import` edges.
  // A side effect read back by `collectSwiftCaptureSideChannel`; captures
  // unchanged.
  recordSwiftNameFacts(filePath, tree.rootNode, wrappers);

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
 *    `if case let u? = find()` / `if case .some(let u) = maybe` → each name
 *      the `case` pattern binds, typed from its value (`bindPattern`)
 *  A clause whose value has no known type that reuses a name declared around
 *  the statement (`if let l = repo.first()` with a parameter `l`) still owns
 *  the name, with no type (`@type-binding.untyped`).
 *
 *  The statement has a FLAT child list (verified, tree-sitter-swift 0.7.1):
 *  each clause is `value_binding_pattern` · `simple_identifier` (the bound
 *  name) · optional `type_annotation` · `=` · value, where value is a
 *  `call_expression` directly, an `await_expression` / `try_expression`
 *  wrapping one, or a name. A shorthand clause (`if let u,`) has no `=` and
 *  no value. A `case` clause is `case` · the parts of its pattern · `=` ·
 *  value. NOTE: every bound name carries the `bound_identifier` field, but
 *  `childForFieldName` returns only the FIRST — so we walk the children in
 *  order instead.
 *
 *  A clause with any other value (a member call, an optional chain) binds no
 *  type, WITHOUT consuming the following clause's value. `if_statement`,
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
  /** Bind `name` after clause value `value`; with `type` undefined, to no known type. */
  const push = (
    tag: string,
    name: SyntaxNode,
    type: Capture | undefined,
    value: SyntaxNode,
    anchor: Capture,
  ): void => {
    const binding = bindingCaptures(name, type);
    out.push({ [tag]: anchor, ...binding, ...confinement });
    if (conditionsEnd !== null && value.endIndex < conditionsEnd.endIndex) {
      out.push({
        [tag]: spanCapture(tag, stmtNode, value),
        ...binding,
        '@type-binding.extent': spanCapture('@type-binding.extent', stmtNode, conditionsEnd),
      });
    }
  };
  /** A clause bound from the end of its value; a guard's from the end of the guard. */
  const clauseAnchor = (tag: string, value: SyntaxNode): Capture =>
    isGuard ? nodeToCapture(tag, stmtNode) : spanCapture(tag, stmtNode, value);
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
  // written type (`let u: User = …`), which binds it whatever its value;
  // `pendingAssigned` records its `=`, which a shorthand clause lacks.
  // `casePattern` collects the parts of a `case` clause's pattern up to its
  // `=`; `caseValue` is set at that `=`, so the next node is the value.
  let pendingName: SyntaxNode | null = null;
  let pendingType: SyntaxNode | null = null;
  let pendingAssigned = false;
  let awaitingName = false;
  let casePattern: SyntaxNode[] | null = null;
  let caseValue = false;
  // Names bound by earlier clauses of this statement, and the binding of
  // those that were typed: a guard alias of one reuses it, since a guard
  // binding starts after the whole guard and cannot read the earlier clause.
  const boundEarlier = new Set<string>();
  const typedEarlier = new Map<
    string,
    { readonly tag: string; readonly at: SyntaxNode; readonly text: string }
  >();
  /**
   * End a shorthand clause (`if let u`, `guard let u,`): it is `let u = u`
   * and ends at its name. It keeps the name's own fact, which for a local or
   * a parameter written as a named or generic type (`User?`, `Box<User>?`)
   * is the unwrapped type. A parameter written as a bracketed collection
   * (`[User]?`) binds its element, not the collection, so the clause hides
   * it, unless an earlier clause already rebound the name.
   */
  const endShorthand = (name: SyntaxNode): void => {
    const written = boundEarlier.has(name.text)
      ? undefined
      : writtenParameterType(stmtNode, name.text);
    if (written !== undefined && isBracketedCollection(written)) {
      const tag = '@type-binding.annotation';
      push(tag, name, undefined, name, clauseAnchor(tag, name));
    }
    if (boundEarlier.has(name.text) || !isPlainOptionalParameter(stmtNode, name.text))
      boundEarlier.add(name.text);
  };

  for (let i = 0; i < stmtNode.childCount; i++) {
    const child = stmtNode.child(i);
    if (child === null) continue;

    // The clause list ends at the body / else / statements.
    if (child.type === 'statements' || child.type === '{' || child.text === 'else') break;

    if (casePattern !== null) {
      if (!caseValue) {
        if (child.text === '=') caseValue = true;
        else casePattern.push(child);
        continue;
      }
      // `case let u? = find()`: each name the pattern binds, typed from the
      // value. A name an earlier clause rebound is not read from outside: it
      // holds that clause's value (`if let a = makeA(), case let b = a`).
      const rebound = child.type === 'simple_identifier' && boundEarlier.has(child.text);
      const bindings: PatternBinding[] = [];
      bindPattern(
        casePattern,
        rebound ? earlierPatternValue(typedEarlier.get(child.text)) : patternValueOf(child, child),
        false,
        bindings,
      );
      for (const { name, value } of bindings) {
        const typed = typedPatternValue(value, name);
        boundEarlier.add(name.text);
        if (typed === undefined) {
          typedEarlier.delete(name.text);
          if (!enclosingDeclares(stmtNode, name.text)) continue;
        } else {
          typedEarlier.set(name.text, { tag: typed.tag, at: name, text: typed.type.text });
        }
        const tag = typed?.tag ?? '@type-binding.annotation';
        push(tag, name, typed?.type, child, clauseAnchor(tag, child));
      }
      casePattern = null;
      caseValue = false;
      continue;
    }

    if (child.type === 'case') {
      casePattern = [];
      pendingName = null;
      pendingType = null;
      awaitingName = false;
      continue;
    }

    if (child.type === 'value_binding_pattern') {
      // A new clause begins; any prior clause whose value never arrived was
      // a non-call clause — drop it without consuming this one.
      pendingName = null;
      pendingType = null;
      pendingAssigned = false;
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
    if (child.text === ',' && !pendingAssigned) {
      // A shorthand clause (`guard let u, ok(u)`) ends at its comma: the next
      // condition is not its value.
      endShorthand(pendingName);
      pendingName = null;
      pendingType = null;
      continue;
    }
    if (child.text === '=') {
      pendingAssigned = true;
      continue;
    }
    if (child.text === ',') continue;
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
    // `let a = a` unwraps one optional layer of a not-yet-rebound parameter
    // (`a: User??`). The parameter's fact already names the unwrapped type,
    // so a later `let u = a` may still alias it.
    const selfUnwrap =
      pendingType === null &&
      child.type === 'simple_identifier' &&
      child.text === pendingName.text &&
      !boundEarlier.has(child.text) &&
      isPlainOptionalParameter(stmtNode, child.text);
    if (pendingType !== null) {
      // `if let u: User = find()`: the written type, whatever the value. Like
      // a call clause, the value still reads any outer name it shadows.
      const tag = '@type-binding.annotation';
      typedEarlier.set(pendingName.text, { tag, at: pendingType, text: pendingType.text });
      push(
        tag,
        pendingName,
        syntheticCapture('@type-binding.type', pendingType, pendingType.text),
        child,
        clauseAnchor(tag, child),
      );
    } else if (earlier !== undefined) {
      // `guard let a = f(), let u = a`: `u` takes `a`'s own type source.
      push(
        earlier.tag,
        pendingName,
        syntheticCapture('@type-binding.type', earlier.at, earlier.text),
        child,
        nodeToCapture(earlier.tag, stmtNode),
      );
      typedEarlier.set(pendingName.text, earlier);
    } else if (callee !== null) {
      const tag = '@type-binding.constructor';
      typedEarlier.set(pendingName.text, { tag, at: callee, text: callee.text });
      push(
        tag,
        pendingName,
        syntheticCapture('@type-binding.type', callee, callee.text),
        child,
        clauseAnchor(tag, child),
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
      typedEarlier.set(pendingName.text, { tag, at: child, text: child.text });
      push(
        tag,
        pendingName,
        syntheticCapture('@type-binding.type', child, child.text),
        child,
        isGuard ? nodeToCapture(tag, stmtNode) : nodeToCapture(tag, child),
      );
    } else {
      // An untyped clause hides any earlier typed clause of the same name,
      // and any declaration of the name around the statement.
      typedEarlier.delete(pendingName.text);
      if (!selfUnwrap && enclosingDeclares(stmtNode, pendingName.text)) {
        const tag = '@type-binding.annotation';
        push(tag, pendingName, undefined, child, clauseAnchor(tag, child));
      }
    }
    if (!selfUnwrap) boundEarlier.add(pendingName.text);
    pendingName = null;
    pendingType = null;
    pendingAssigned = false;
  }
  // A shorthand last clause (`if let u {`, `guard let u else`) ends at the body.
  if (pendingName !== null && !pendingAssigned) endShorthand(pendingName);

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
 * The declaration fact of an untyped `let l = repo.admin()` whose value no
 * type-binding pattern reads (a member or static callee, an additive call),
 * where `l` hides a name declared around it (#4483). Like any declaration of
 * a value of unknown type, it owns `l` over its span with no type, so its call
 * result has a declaration to type. Without it the result is dropped where an
 * outer local owns `l`, and retypes `l` scope-wide where only the parameter
 * does. A simple callee (also under `try` / `await`) is read by the
 * `@type-binding.constructor` patterns, `Type.init(…)` by
 * `synthesizeInitCtorBinding`; both already declare `l`.
 */
function synthesizeCallResultOwner(
  property: SyntaxNode,
  call: SyntaxNode,
  name: SyntaxNode,
): CaptureMatch | null {
  if (call.namedChild(0)?.type === 'simple_identifier') return null;
  if (synthesizeInitCtorBinding(property) !== null) return null;
  if (!enclosingDeclares(property, name.text)) return null;
  const m: Record<string, Capture> = {
    '@type-binding.annotation': nodeToCapture('@type-binding.annotation', property),
    ...bindingCaptures(name, undefined),
  };
  attachBlockExtent(m, property);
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
 * Synthesize the loop variable bindings of a `for` loop (#4483). A plain
 * `for u in users` binds `u` to what iterating `users` yields, the element of
 * its written type (`[User]`, `inout [User]` and `Array<User>` yield `User`,
 * `[[User]]` yields `[User]`), or to the written type of `for u: User in
 * users`. The binding is that type, never an alias of the collection: the
 * collection's own binding is the collection, and an alias would read it at
 * the loop, where a nearer declaration may hide it. A tuple or `case` item
 * (`for (i, u) in xs.enumerated()`, `for case let u? in xs`) binds each of its
 * names from the element (`bindPattern`). A variable whose type is not known
 * still owns a name declared around the loop, with no type.
 *
 * The anchor runs from `for` to the end of the collection and the
 * `@type-binding.extent` is the whole loop, so a variable reusing a
 * parameter's name owns it after the collection (its `where` clause and body)
 * to the loop's end, and the parameter's type is back after. The collection
 * still reads the outer name: `for users in users` iterates the parameter.
 */
function synthesizeForInBindings(forNode: SyntaxNode): CaptureMatch[] {
  const item = forNode.childForFieldName('item');
  if (item === null) return [];
  const collection = forNode.childForFieldName('collection');
  const anchor = (tag: string): Capture =>
    collection === null ? nodeToCapture(tag, forNode) : spanCapture(tag, forNode, collection);
  const extent = { '@type-binding.extent': nodeToCapture('@type-binding.extent', forNode) };
  const name = plainLoopVariable(forNode);
  if (name !== null) {
    const type = loopVariableType(forNode);
    if (type === undefined) {
      if (!enclosingDeclares(forNode, name.text)) return [];
      const tag = '@type-binding.annotation';
      return [{ [tag]: anchor(tag), ...bindingCaptures(name, undefined), ...extent }];
    }
    const tag = '@type-binding.annotation';
    return [
      {
        [tag]: anchor(tag),
        '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
        '@type-binding.type': syntheticCapture(
          '@type-binding.type',
          loopAnnotation(forNode) ?? collection ?? forNode,
          type,
        ),
        ...extent,
      },
    ];
  }
  const bindings: PatternBinding[] = [];
  const element = loopElement(forNode);
  // Without `case`, a loop item binds its bare names (`for (i, u) in …`).
  const implicit = !item.children.some((child) => child.type === 'case');
  bindPattern(
    item.children,
    element === undefined ? undefined : { written: element },
    implicit,
    bindings,
  );
  return patternBindingMatches(bindings, forNode, anchor, extent);
}

/**
 * What a pattern is matched against, as far as typing its names goes: a
 * written type (`User?`, `(User, Int)`, an enum's name) or a bare call whose
 * return type a name takes; `undefined` when neither is known.
 */
type PatternValue = { readonly written: string } | { readonly callee: SyntaxNode } | undefined;

/**
 * The value an earlier clause bound a name to, as a pattern reads it: its
 * written type or its constructing call. An alias of another name is not
 * followed here.
 */
function earlierPatternValue(
  earlier: { readonly tag: string; readonly at: SyntaxNode; readonly text: string } | undefined,
): PatternValue {
  if (earlier?.tag === '@type-binding.constructor') return { callee: earlier.at };
  if (earlier?.tag === '@type-binding.annotation') return { written: earlier.text };
  return undefined;
}

/** A name a pattern binds, and the value it holds. */
interface PatternBinding {
  readonly name: SyntaxNode;
  readonly value: PatternValue;
}

/** The value of `value`, read where `context` reads it: a name's written type, or a bare call. */
function patternValueOf(value: SyntaxNode | null, context: SyntaxNode): PatternValue {
  if (value === null) return undefined;
  if (value.type === 'simple_identifier') {
    const written = writtenTypeAt(context, value.text);
    return written === undefined ? undefined : { written };
  }
  const callee = optionalBindingCallee(value);
  return callee === null ? undefined : { callee };
}

/**
 * Collect the names a pattern binds into `out`, each with the value it holds
 * when `value` is matched against the pattern. `parts` are a pattern node's
 * children, or the flat parts of an `if case` clause, whose top-level pattern
 * the grammar spreads over the statement. A `let` / `var` binds every bare
 * name after it (`case let (a, b)`), as `implicit` does from the start (a
 * `for` item, a tuple declaration); otherwise only `bound_identifier`s bind.
 *
 *   `let u` / `u`          → the value
 *   `let u?`, `.some(let u)` → the value with one optional layer unwrapped
 *   `let u as User`        → `User`
 *   `(let a, let b)`       → each element of a written tuple type
 *   `.user(let u)`, `Wrap.user(let u)` → each payload of the case of an enum
 *                            declared in this file
 *
 * A name in any other position holds a value of unknown type.
 */
function bindPattern(
  parts: readonly SyntaxNode[],
  value: PatternValue,
  implicit: boolean,
  out: PatternBinding[],
): void {
  let start = 0;
  for (; start < parts.length; start++) {
    const part = parts[start];
    if (part.type === 'value_binding_pattern') implicit = true;
    else if (part.type !== 'case') break;
  }
  const rest = parts.slice(start);
  if (rest.length === 0) return;
  const cast = rest.findIndex((part) => part.type === 'as');
  if (cast >= 0) {
    const type = rest[cast + 1];
    bindPattern(
      rest.slice(0, cast),
      type === undefined ? undefined : { written: type.text },
      implicit,
      out,
    );
    return;
  }
  if (rest.length === 1 && rest[0].type === 'pattern') {
    bindPattern(rest[0].children, value, implicit, out);
    return;
  }
  const dot = rest.findIndex(
    (part, i) => part.type === '.' && rest[i + 1]?.type === 'simple_identifier',
  );
  if (dot >= 0) {
    const caseName = rest[dot + 1].text;
    const prefix = rest
      .slice(0, dot)
      .map((part) => part.text)
      .join('');
    const payload = rest.slice(dot + 2).filter((part) => part.type === 'pattern');
    if (caseName === 'some' && (prefix === '' || /^(?:Swift\.)?Optional(?:<.*>)?$/.test(prefix))) {
      for (const part of payload) bindPattern([part], unwrapOptional(value), implicit, out);
      return;
    }
    const types = enumPayloadTypes(
      rest[dot],
      prefix !== '' ? prefix : enumTypeName(value),
      caseName,
    );
    payload.forEach((part, i) =>
      bindPattern(
        [part],
        types?.length === payload.length ? { written: types[i] } : undefined,
        implicit,
        out,
      ),
    );
    return;
  }
  if (rest[0].type === '(') {
    const elements = rest.filter((part) => part.type === 'pattern');
    const types =
      value !== undefined && 'written' in value ? tupleElementTypes(value.written) : undefined;
    elements.forEach((part, i) =>
      bindPattern(
        [part],
        types?.length === elements.length ? { written: types[i] } : undefined,
        implicit,
        out,
      ),
    );
    return;
  }
  const name = rest.find((part) => part.type === 'simple_identifier' && bindsName(part, implicit));
  if (name !== undefined) {
    const unwrap = rest.some((part) => part.type === '?');
    out.push({ name, value: unwrap ? unwrapOptional(value) : value });
    return;
  }
  for (const part of rest)
    if (part.type === 'pattern') bindPattern([part], undefined, implicit, out);
}

/** Does identifier `id` of a pattern bind its name: as a `bound_identifier`, or bare under a `let`? */
function bindsName(id: SyntaxNode, implicit: boolean): boolean {
  if (id.parent?.childrenForFieldName('bound_identifier').some((bound) => bound.id === id.id))
    return true;
  // `.user` is an enum case, never a name.
  return implicit && id.previousSibling?.type !== '.';
}

/** The value inside an optional value (`User?` → `User`); a call's binding unwraps by itself. */
function unwrapOptional(value: PatternValue): PatternValue {
  if (value === undefined || !('written' in value)) return value;
  const text = value.written.trim();
  if (text.endsWith('?') || text.endsWith('!')) return { written: text.slice(0, -1).trim() };
  const generic = /^(?:Swift\.)?Optional<(.+)>$/.exec(text);
  return generic !== null && balanced(generic[1]) ? { written: generic[1].trim() } : undefined;
}

/** The name of the enum a written type names (`Wrap`, `Models.Wrap?` → `Wrap`). */
function enumTypeName(value: PatternValue): string | undefined {
  if (value === undefined || !('written' in value)) return undefined;
  const text = value.written.trim().replace(/[?!]+$/, '');
  return /^[A-Za-z_][\w.]*$/.test(text) ? text.slice(text.lastIndexOf('.') + 1) : undefined;
}

/**
 * The element types of a written tuple type (`(User, Int)`, `(user: User,
 * n: Int)` → `User`, `Int`); `undefined` for any other spelling.
 */
function tupleElementTypes(written: string): string[] | undefined {
  const text = written.trim();
  if (!text.startsWith('(') || !text.endsWith(')')) return undefined;
  const inner = text.slice(1, -1);
  if (!balanced(inner)) return undefined;
  const elements: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch === '[' || ch === '<' || ch === '(') depth++;
    else if (ch === ']' || ch === '>' || ch === ')') depth--;
    else if (ch === ',' && depth === 0) {
      elements.push(inner.slice(from, i));
      from = i + 1;
    }
  }
  elements.push(inner.slice(from));
  if (elements.length < 2) return undefined;
  return elements.map((element) => element.replace(/^\s*[A-Za-z_]\w*\s*:/, '').trim());
}

/**
 * Per tree: each enum this file declares, by name, mapped to the payload types
 * of each of its cases (`case user(User)` → `user: [User]`). An enum whose name
 * two declarations share, or a generic one (its payload may name a type
 * parameter), maps to `null`.
 */
const enumCasesByTree = new WeakMap<
  object,
  ReadonlyMap<string, ReadonlyMap<string, readonly string[]> | null>
>();

/** The payload types of case `caseName` of the enum `enumName` this file declares. */
function enumPayloadTypes(
  at: SyntaxNode,
  enumName: string | undefined,
  caseName: string,
): readonly string[] | undefined {
  if (enumName === undefined) return undefined;
  let byEnum = enumCasesByTree.get(at.tree);
  if (byEnum === undefined)
    enumCasesByTree.set(at.tree, (byEnum = indexEnumCases(at.tree.rootNode)));
  return byEnum.get(enumName.slice(enumName.lastIndexOf('.') + 1))?.get(caseName);
}

function indexEnumCases(root: SyntaxNode): Map<string, Map<string, string[]> | null> {
  const byEnum = new Map<string, Map<string, string[]> | null>();
  for (const decl of root.descendantsOfType('class_declaration')) {
    if (decl.childForFieldName('declaration_kind')?.text !== 'enum') continue;
    const name = decl.childForFieldName('name');
    if (name?.type !== 'type_identifier') continue;
    if (byEnum.has(name.text) || decl.namedChildren.some((c) => c.type === 'type_parameters')) {
      byEnum.set(name.text, null);
      continue;
    }
    const cases = new Map<string, string[]>();
    for (const entry of decl.childForFieldName('body')?.namedChildren ?? []) {
      if (entry.type !== 'enum_entry') continue;
      // `case user(User), pair(User, Admin)`: each name, then its payload.
      let caseName: string | undefined;
      for (let i = 0; i < entry.childCount; i++) {
        const field = entry.fieldNameForChild(i);
        const child = entry.child(i);
        if (child === null) continue;
        if (field === 'name') cases.set((caseName = child.text), []);
        else if (field === 'data_contents' && caseName !== undefined)
          cases.set(
            caseName,
            child.childrenForFieldName('name').map((type) => type.text),
          );
      }
    }
    byEnum.set(name.text, cases);
  }
  return byEnum;
}

/** The binding tag and type capture for a name holding `value`; `undefined` if it names no type. */
function typedPatternValue(
  value: PatternValue,
  at: SyntaxNode,
): { readonly tag: string; readonly type: Capture } | undefined {
  if (value === undefined) return undefined;
  if ('callee' in value)
    return {
      tag: '@type-binding.constructor',
      type: syntheticCapture('@type-binding.type', value.callee, value.callee.text),
    };
  const text = value.written.replace(/^inout\s+/, '').trim();
  // A tuple or function type names no receiver type.
  if (text === '' || text.startsWith('(') || text.includes('->') || !balanced(text))
    return undefined;
  return {
    tag: '@type-binding.annotation',
    type: syntheticCapture('@type-binding.type', at, text),
  };
}

/** The name and type captures of a binding of `name`; with `type` undefined, to no known type. */
function bindingCaptures(name: SyntaxNode, type: Capture | undefined): Record<string, Capture> {
  return {
    '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
    '@type-binding.type': type ?? syntheticCapture('@type-binding.type', name, name.text),
    ...(type === undefined
      ? { '@type-binding.untyped': syntheticCapture('@type-binding.untyped', name, '') }
      : {}),
  };
}

/**
 * One binding match per name in `bindings`, anchored by `anchor` and carrying
 * `extra` (its extent). The alternatives of one `case` bind a name to the same
 * type, so a typed one is kept. A name of unknown type is bound only where it
 * hides a name declared around `site` (`enclosingDeclares`).
 */
function patternBindingMatches(
  bindings: readonly PatternBinding[],
  site: SyntaxNode,
  anchor: (tag: string) => Capture,
  extra: Readonly<Record<string, Capture>>,
): CaptureMatch[] {
  const byName = new Map<
    string,
    { readonly name: SyntaxNode; readonly typed: ReturnType<typeof typedPatternValue> }
  >();
  for (const { name, value } of bindings) {
    const typed = typedPatternValue(value, name);
    const previous = byName.get(name.text);
    if (previous === undefined || (previous.typed === undefined && typed !== undefined))
      byName.set(name.text, { name, typed });
  }
  const out: CaptureMatch[] = [];
  for (const { name, typed } of byName.values()) {
    if (typed === undefined && !enclosingDeclares(site, name.text)) continue;
    const tag = typed?.tag ?? '@type-binding.annotation';
    out.push({ [tag]: anchor(tag), ...bindingCaptures(name, typed?.type), ...extra });
  }
  return out;
}

/** The bindings of a `switch` case, `catch` clause, closure or tuple declaration (#4483). */
function synthesizePatternSiteBindings(site: SyntaxNode): CaptureMatch[] {
  switch (site.type) {
    case 'switch_entry':
      return switchCaseBindings(site);
    case 'catch_block':
      return catchBindings(site);
    case 'lambda_literal':
      return closureBindings(site);
    default:
      return tupleDeclarationBindings(site);
  }
}

/**
 * A `switch` case binds its pattern's names from the switch's subject, from the
 * end of its last pattern (its `where` clause on) to the end of the case.
 */
function switchCaseBindings(entry: SyntaxNode): CaptureMatch[] {
  const patterns = entry.namedChildren.filter((child) => child.type === 'switch_pattern');
  const last = patterns[patterns.length - 1];
  if (last === undefined) return [];
  const statement = entry.parent;
  const subject =
    statement?.type === 'switch_statement' ? statement.childForFieldName('expr') : null;
  const value = patternValueOf(subject, statement ?? entry);
  const bindings: PatternBinding[] = [];
  for (const pattern of patterns) bindPattern(pattern.namedChildren, value, false, bindings);
  return patternBindingMatches(bindings, entry, (tag) => spanCapture(tag, entry, last), {
    '@type-binding.extent': nodeToCapture('@type-binding.extent', entry),
  });
}

/**
 * A `catch` clause binds its pattern's names (`catch Wrap.user(let u)`,
 * `catch let e as Failure`) over its body; a bare `catch` binds `error`, of no
 * type known here.
 */
function catchBindings(block: SyntaxNode): CaptureMatch[] {
  const extent = { '@type-binding.extent': nodeToCapture('@type-binding.extent', block) };
  const error = block.childForFieldName('error');
  if (error === null) {
    const keyword = block.firstChild;
    if (keyword === null || !enclosingDeclares(block, 'error')) return [];
    const tag = '@type-binding.annotation';
    return [
      {
        [tag]: nodeToCapture(tag, keyword),
        '@type-binding.name': syntheticCapture('@type-binding.name', keyword, 'error'),
        '@type-binding.type': syntheticCapture('@type-binding.type', keyword, 'error'),
        '@type-binding.untyped': syntheticCapture('@type-binding.untyped', keyword, ''),
        ...extent,
      },
    ];
  }
  const bindings: PatternBinding[] = [];
  bindPattern([error], undefined, false, bindings);
  return patternBindingMatches(bindings, block, (tag) => spanCapture(tag, block, error), extent);
}

/** Array methods whose closure argument takes one element per call (`xs.forEach { u in }`). */
const SWIFT_ELEMENT_CLOSURE_METHODS = new Set([
  'forEach',
  'map',
  'compactMap',
  'flatMap',
  'filter',
  'first',
  'last',
  'contains',
  'allSatisfy',
  'firstIndex',
  'lastIndex',
  'drop',
  'prefix',
  'removeAll',
]);

/**
 * A closure binds its parameters over its body, typed by their written type
 * (`{ (u: User) in }`), or, as the one parameter of a closure passed to an
 * element method of an array (`xs.forEach { u in }`), by the array's element.
 * A capture-list item that rebinds a name (`[u = other]`) holds `other`'s
 * value, read where the closure is created; the name is bound after the list.
 */
function closureBindings(lambda: SyntaxNode): CaptureMatch[] {
  const extent = { '@type-binding.extent': nodeToCapture('@type-binding.extent', lambda) };
  const out: CaptureMatch[] = [];
  const captureList = lambda.childForFieldName('captures');
  if (captureList !== null) {
    const bindings: PatternBinding[] = [];
    for (const item of captureList.namedChildren) {
      if (item.type !== 'capture_list_item') continue;
      const name = item.childForFieldName('name');
      const value = item.childForFieldName('value');
      // `[u]`, `[weak u]` and `[u = u]` capture the outer value itself.
      if (name === null || value === null) continue;
      if (value.type === 'simple_identifier' && value.text === name.text) continue;
      bindings.push({ name, value: patternValueOf(value, lambda) });
    }
    out.push(
      ...patternBindingMatches(
        bindings,
        lambda,
        (tag) => spanCapture(tag, lambda, captureList),
        extent,
      ),
    );
  }
  const signature = lambda.childForFieldName('type');
  const parameters =
    signature?.namedChildren
      .find((child) => child.type === 'lambda_function_type_parameters')
      ?.namedChildren.filter((child) => child.type === 'lambda_parameter') ?? [];
  if (signature !== null && parameters.length > 0) {
    const element = parameters.length === 1 ? higherOrderElement(lambda) : undefined;
    const bindings: PatternBinding[] = [];
    for (const parameter of parameters) {
      const [name, type] = parameter.childrenForFieldName('name');
      if (name?.type !== 'simple_identifier' || name.text === '_') continue;
      const written = type?.text ?? element;
      bindings.push({ name, value: written === undefined ? undefined : { written } });
    }
    out.push(
      ...patternBindingMatches(
        bindings,
        lambda,
        (tag) => spanCapture(tag, lambda, signature),
        extent,
      ),
    );
  }
  return out;
}

/** The element a closure argument of `xs.forEach { … }` and the like takes, from `xs`'s written type. */
function higherOrderElement(lambda: SyntaxNode): string | undefined {
  let suffix = lambda.parent;
  if (suffix?.type === 'value_argument') suffix = suffix.parent?.parent ?? null;
  const call = suffix?.type === 'call_suffix' ? suffix.parent : null;
  if (call?.type !== 'call_expression') return undefined;
  const callee = call.namedChild(0);
  if (callee?.type !== 'navigation_expression') return undefined;
  const target = callee.childForFieldName('target');
  const method = callee.childForFieldName('suffix')?.childForFieldName('suffix');
  if (
    target?.type !== 'simple_identifier' ||
    !SWIFT_ELEMENT_CLOSURE_METHODS.has(method?.text ?? '')
  )
    return undefined;
  return iterationElement(writtenTypeAt(call, target.text));
}

/**
 * A tuple declaration (`let (a, b) = t`) binds each name to the element of its
 * written type, or of the value's (`t: (User, Int)`), from the end of the
 * declaration; one in a nested block only to the end of that block.
 */
function tupleDeclarationBindings(declaration: SyntaxNode): CaptureMatch[] {
  const pattern = declaration.childForFieldName('name');
  if (pattern === null) return [];
  const annotation = declaration.namedChildren
    .find((child) => child.type === 'type_annotation')
    ?.childForFieldName('name');
  const value =
    annotation != null
      ? { written: annotation.text }
      : patternValueOf(declaration.childForFieldName('value'), declaration);
  const bindings: PatternBinding[] = [];
  bindPattern([pattern], value, true, bindings);
  const extent: Record<string, Capture> = {};
  attachBlockExtent(extent, declaration);
  return patternBindingMatches(
    bindings,
    declaration,
    (tag) => nodeToCapture(tag, declaration),
    extent,
  );
}

/**
 * The written type of each element a `for` loop with a tuple or `case` item
 * iterates: its annotation, or the element of its collection's written type
 * (`[(User, Int)]` → `(User, Int)`, `[String: User]` → `(String, User)`), or
 * offset and element for `xs.enumerated()`.
 */
function loopElement(forNode: SyntaxNode): string | undefined {
  const annotation = forNode.namedChildren.find((child) => child.type === 'type_annotation');
  if (annotation !== undefined)
    return (annotation.childForFieldName('name') ?? annotation.lastNamedChild)?.text;
  const collection = forNode.childForFieldName('collection');
  if (collection === null) return undefined;
  if (collection.type === 'simple_identifier')
    return collectionElement(writtenTypeAt(forNode, collection.text));
  const callee = collection.type === 'call_expression' ? collection.namedChild(0) : null;
  if (callee?.type !== 'navigation_expression' || countCallArguments(collection) !== 0)
    return undefined;
  const target = callee.childForFieldName('target');
  const method = callee.childForFieldName('suffix')?.childForFieldName('suffix');
  if (target?.type !== 'simple_identifier' || method?.text !== 'enumerated') return undefined;
  const element = collectionElement(writtenTypeAt(forNode, target.text));
  return element === undefined ? undefined : `(Int, ${element})`;
}

/** What iterating a value of written type `written` yields, a tuple included (`iterationElement`). */
function collectionElement(written: string | undefined): string | undefined {
  if (written === undefined) return undefined;
  const element = sequenceElement(written.trim());
  if (element === undefined) return undefined;
  let depth = 0;
  for (let i = 0; i < element.length; i++) {
    const ch = element[i];
    if (ch === '[' || ch === '<' || ch === '(') depth++;
    else if (ch === ']' || ch === '>' || ch === ')') depth--;
    // `[K: V]` iterates `(key, value)` pairs.
    else if (ch === ':' && depth === 0)
      return `(${element.slice(0, i).trim()}, ${element.slice(i + 1).trim()})`;
  }
  return element.startsWith('(') ? element : iterationElement(written);
}

/**
 * Is `name` declared around `node` in its function: a parameter of an
 * enclosing function or closure, a capture, or a local, loop or pattern
 * binding of an enclosing block (`shadowsAt`)? A binding of unknown type that
 * reuses such a name still hides it; any other name has no fact here to hide.
 */
function enclosingDeclares(node: SyntaxNode, name: string): boolean {
  let child = node;
  for (let owner = node.parent; owner !== null; child = owner, owner = owner.parent) {
    if (SWIFT_PARAMETER_OWNERS.has(owner.type)) {
      if (parameterSpelling(owner, name) !== null) return true;
      // A nested function sees the declarations around it.
      if (owner.type !== 'function_declaration') return false;
      continue;
    }
    if (SWIFT_TYPE_DECLARATIONS.has(owner.type)) return false;
    if (shadowsAt(owner, child, name)) return true;
  }
  return false;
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
 * written type is known where the loop reads it (`writtenTypeAt`), a tuple
 * included (`collectionElement`).
 */
function loopVariableType(forNode: SyntaxNode): string | undefined {
  if (plainLoopVariable(forNode) === null) return undefined;
  const annotated = loopAnnotation(forNode);
  if (annotated !== undefined) return annotated.text;
  const collection = forNode.childForFieldName('collection');
  if (collection?.type !== 'simple_identifier') return undefined;
  // A dictionary or tuple array yields a tuple (`[String: User]` → `(String, User)`).
  return collectionElement(writtenTypeAt(forNode, collection.text));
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
    if (shadowsAt(owner, child, name)) {
      const stmt =
        owner.type === 'if_statement' ? owner : lastDeclarationBefore(owner, child, name);
      // `let users: [User] = []`: the local's written type.
      if (stmt?.type === 'property_declaration') return declaredType(stmt, name);
      // `if let users` / `guard let users = users`: the unwrapped value of a
      // plain name, read where the statement reads it.
      const source = stmt === null ? undefined : optionalAliasSource(stmt, name);
      if (source === undefined) return undefined;
      const written = writtenTypeAt(stmt!, source);
      const unwrapped = unwrapOptional(written === undefined ? undefined : { written });
      return unwrapped !== undefined && 'written' in unwrapped ? unwrapped.written : undefined;
    }
  }
  return undefined;
}

/**
 * The written type `let` / `var` declaration `stmt` gives plain name `name`
 * (`let xs: [User] = []`, `let a = 1, xs: [User] = []`); `undefined` when its
 * own clause has no annotation or binds it through a tuple.
 */
function declaredType(stmt: SyntaxNode, name: string): string | undefined {
  const children = stmt.namedChildren;
  const at = children.findIndex(
    (child) =>
      child.type === 'pattern' &&
      child.namedChildCount === 1 &&
      child.childForFieldName('bound_identifier')?.text === name,
  );
  const annotation = at < 0 ? undefined : children[at + 1];
  if (annotation?.type !== 'type_annotation') return undefined;
  return annotation.childForFieldName('name')?.text;
}

/**
 * The last `let` / `var` / guard of block `owner` before `child` that declares
 * `name`; `null` for any other owner.
 */
function lastDeclarationBefore(
  owner: SyntaxNode,
  child: SyntaxNode,
  name: string,
): SyntaxNode | null {
  if (owner.type !== 'statements') return null;
  for (let i = owner.namedChildCount - 1; i >= 0; i--) {
    const stmt = owner.namedChild(i);
    if (stmt === null || stmt.startIndex >= child.startIndex) continue;
    if (!namesDeclaredAfter(stmt).includes(name)) continue;
    return stmt.type === 'guard_statement' || stmt.type === 'property_declaration' ? stmt : null;
  }
  return null;
}

/**
 * The plain name an `if let` / `guard let` clause binding `name` unwraps:
 * `name` itself for a shorthand clause (`let users`), else the bare name of
 * its value (`let list = users`). `undefined` for a written type, any other
 * value, or when another clause of the statement binds either name.
 */
function optionalAliasSource(stmt: SyntaxNode, name: string): string | undefined {
  const bound = headerBoundNames(stmt);
  if (bound.filter((n) => n === name).length !== 1) return undefined;
  const id = stmt.childrenForFieldName('bound_identifier').find((n) => n.text === name);
  if (id === undefined) return undefined;
  const ends = (node: SyntaxNode | null): boolean =>
    node === null ||
    node.type === ',' ||
    node.type === '{' ||
    node.type === 'else' ||
    node.type === 'statements';
  const next = id.nextSibling;
  if (ends(next)) return name;
  if (next?.type !== '=') return undefined;
  const value = next.nextSibling;
  if (value?.type !== 'simple_identifier' || !ends(value.nextSibling)) return undefined;
  return value.text === name || !bound.includes(value.text) ? value.text : undefined;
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
  const element = sequenceElement(written.trim());
  // A colon outside brackets makes the collection a dictionary (`[K: V]`); one
  // inside them belongs to a dictionary element (`[[K: V]]` yields `[K: V]`).
  if (element === undefined || hasTopLevelColon(element)) return undefined;
  const generic = SWIFT_GENERIC_ARRAY.exec(element);
  if (generic !== null && balanced(generic[1])) return `[${generic[1].trim()}]`;
  if (SWIFT_PLAIN_OPTIONAL.test(element) || arrayElement(element) !== undefined) return element;
  const base = /^([A-Za-z_][\w.]*)<.*>[?!]*$/.exec(element)?.[1];
  if (base === undefined || !balanced(element)) return undefined;
  return SWIFT_STRIPPED_CONTAINERS.has(base.slice(base.lastIndexOf('.') + 1)) ? undefined : element;
}

/** `text` has a `:` outside any `[]`, `<>` or `()` (the `>` of `->` closes nothing). */
function hasTopLevelColon(text: string): boolean {
  let depth = 0;
  let previous = '';
  for (const char of text) {
    if (char === '[' || char === '<' || char === '(') depth++;
    else if (char === ']' || char === ')' || (char === '>' && previous !== '-')) depth--;
    else if (char === ':' && depth === 0) return true;
    previous = char;
  }
  return false;
}

/**
 * The element of an array, or of a `Set`, `ContiguousArray` or `ArraySlice`
 * (optionally `Swift.`-qualified): what iterating the collection yields.
 */
function sequenceElement(text: string): string | undefined {
  const array = arrayElement(text);
  if (array !== undefined) return array;
  const container = /^(?:Swift\.)?(\w+)<(.+)>$/.exec(text);
  if (container === null || !SWIFT_STRIPPED_CONTAINERS.has(container[1]!)) return undefined;
  return balanced(container[2]!) ? container[2]!.trim() : undefined;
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
 * Is `written`, without its optional layers, a bracketed collection? Such a
 * parameter does not bind the value an `if let` unwraps: it keeps its
 * spelling, which normalization strips to an array's element (`[User]?`
 * binds `User`) and which names no type for a dictionary (`[String: User]?`).
 * A named or generic type (`User?`, `Box<User>?`, `Set<User>?`) binds its
 * base type, which is also the type of the unwrapped value.
 */
function isBracketedCollection(written: string): boolean {
  const unwrapped = written.replace(/[?!]+$/, '').trim();
  return unwrapped.startsWith('[') && unwrapped.endsWith(']');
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
