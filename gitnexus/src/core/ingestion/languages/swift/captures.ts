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
 *   2. **Optional bindings** — `if let u = getUser()` / `guard let …`
 *      synthesize a `@type-binding.constructor` (name → callee) by
 *      walking the anchored statement (`@optional.binding`).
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
 * Capture output is deterministic for the input source text. The provider's
 * side-channel collector serializes this file's name facts and overload/access
 * metadata onto ParsedFile before the next file is extracted. No I/O.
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
import { canonicalName } from './identifiers.js';
import { swiftDeclaredAccess } from './declared-access.js';
import { computeSwiftArityMetadata } from './arity-metadata.js';
import { isVariadicParameter, omissible } from './parameter-shape.js';
import {
  findEnclosingTypeDeclaration,
  synthesizeSwiftReceiverBinding,
} from './receiver-binding.js';
import { synthesizeSwiftSignatureBindings } from './signature-bindings.js';
import { optionalBindingCallee, optionalConstructorBindings } from './nested-bindings.js';
import { swiftMethodConfig } from '../../method-extractors/configs/swift.js';
import { getSwiftParser, getSwiftScopeQuery } from './query.js';
import { preprocessSwiftConditionalDirectives } from './conditional-directive-preprocess.js';
import { recordCacheHit, recordCacheMiss } from './cache-stats.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { synthesizeCallableFlowCaptures } from '../../utils/callable-flow-captures.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';
import { recordSwiftNameFacts, type SwiftIndexSignature } from './name-facts.js';
import {
  swiftAdditiveIndexBase,
  swiftArrayCallBase,
  swiftOptionalIndexAllowed,
  swiftRepeatedIndexBase,
  swiftRepeatedElementSubscript,
  type SwiftNamedOptionalIndex,
} from './optional-index.js';
import { encodeReceiverChain } from '../../utils/receiver-chain-codec.js';
import { collectSwiftWrapperFacts } from './wrapper-facts.js';
import {
  beginSwiftOverloadLabelCapture,
  captureSwiftArgumentLabels,
  captureSwiftParameterLabels,
} from './overload-labels.js';

const SWIFT_INTEGER_LITERALS = new Set([
  'integer_literal',
  'hex_literal',
  'oct_literal',
  'bin_literal',
]);

const SWIFT_RANGE_EXPRESSIONS = new Set([
  'range_expression',
  'open_start_range_expression',
  'open_end_range_expression',
]);

/** A single unlabeled index may select an element. A written range selects a slice. */
function swiftElementIndexOperand(subscript: SyntaxNode): SyntaxNode | undefined {
  const operands = subscript.lastNamedChild?.firstNamedChild?.namedChildren ?? [];
  if (operands.length !== 1 || operands[0].childForFieldName('name') !== null) return;
  const value = operands[0].childForFieldName('value') ?? operands[0];
  return SWIFT_RANGE_EXPRESSIONS.has(value.type) ? undefined : value;
}

/**
 * A Swift subscript (`repos[0]`, a call node whose suffix is `[...]`) selects
 * one element only with a single unlabeled integer-literal operand. A range, a
 * range held in a variable, a labeled operand (`repos[keyPath: 0]`, a
 * user-defined subscript) or any other operand may select a slice or call an
 * overload, so it is left unresolved.
 */
function swiftSubscriptSelectsElement(
  subscript: SyntaxNode,
  record?: (site: SwiftNamedOptionalIndex) => void,
): boolean {
  const operand = swiftElementIndexOperand(subscript);
  return (
    operand !== undefined &&
    SWIFT_INTEGER_LITERALS.has(operand.type) &&
    swiftOptionalIndexAllowed(subscript, record)
  );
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
  nominalIndices: SwiftNamedOptionalIndex[],
): void {
  const base =
    receiverNode && (swiftAdditiveIndexBase(receiverNode) ?? swiftArrayCallBase(receiverNode));
  if (base && receiverNode && grouped['@reference.call.member']) {
    const selected = swiftSubscriptSelectsElement(receiverNode, (site) =>
      nominalIndices.push(site),
    );
    const chain = encodeReceiverChain(base.text, [{ kind: 'index' }], { truncated: !selected });
    if (chain)
      grouped['@reference.receiver-chain'] = syntheticCapture(
        '@reference.receiver-chain',
        base,
        chain,
      );
    return;
  }
  synthesizeReceiverChainCapture(grouped, receiverNode, undefined, (subscript) =>
    swiftSubscriptSelectsElement(
      subscript,
      subscript.id === receiverNode?.id ? (site) => nominalIndices.push(site) : undefined,
    ),
  );
  if (
    receiverNode?.type !== 'array_literal' ||
    !grouped['@reference.call.member'] ||
    grouped['@reference.receiver-chain']
  )
    return;
  const elements = receiverNode.childrenForFieldName('element');
  if (elements.length !== 1 || !SWIFT_INTEGER_LITERALS.has(elements[0].type)) return;
  const name = swiftRepeatedIndexBase(receiverNode);
  const chain = name && encodeReceiverChain(name, [{ kind: 'index' }]);
  if (chain)
    grouped['@reference.receiver-chain'] = syntheticCapture(
      '@reference.receiver-chain',
      receiverNode,
      chain,
    );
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

/** The member name a Swift subscript is recorded under (`ScopeResolver.subscriptMemberName`). */
export const SWIFT_SUBSCRIPT_MEMBER = 'subscript';

/** Capture each declaration callable with one unlabeled operand. A declaration
 *  whose signature or access cannot establish a concrete result still competes
 *  with other subscripts on the same type. */
/** The type body whose subscript `node` is, or null when the declaration is not a
 *  non-static member of a class, struct, enum, actor or extension. */
function subscriptTypeDeclaration(node: SyntaxNode): SyntaxNode | null {
  const typeDecl = findEnclosingTypeDeclaration(node);
  if (
    typeDecl === null ||
    !SUBSCRIPT_OWNER_KINDS.has(swiftDeclarationKind(typeDecl) ?? '') ||
    node.parent?.parent?.id !== typeDecl.id ||
    isStaticSwiftSubscript(node)
  ) {
    return null;
  }
  return typeDecl;
}

function isUnlabeledParameter(parameter: SyntaxNode): boolean {
  const label = parameter.childForFieldName('external_name');
  return label === null || label.text === '_';
}

/** The parameters one unlabeled operand could be passed to, or null when the
 *  call shape cannot be a single unlabeled index. */
function operandParameters(parameters: readonly SyntaxNode[]): readonly SyntaxNode[] | null {
  const required = parameters.filter((parameter) => !omissible(parameter));
  const operand = parameters.find(isUnlabeledParameter);
  if (!operand || required.some((parameter) => parameter.id !== operand.id)) return null;
  return [operand];
}

function singleOperandType(possible: readonly SyntaxNode[]): string | undefined {
  const operandTypes = new Set(
    possible
      .filter(isUnlabeledParameter)
      .map(
        (parameter) => parameter.namedChildren.find((child) => child.type === 'user_type')?.text,
      ),
  );
  return operandTypes.size === 1 ? [...operandTypes][0] : undefined;
}

function subscriptForm(parameters: readonly SyntaxNode[]): SwiftIndexSignature['form'] {
  if (parameters.some(isVariadicParameter)) return 'variadic';
  return parameters.length > 1 ? 'defaulted' : 'ordinary';
}

function synthesizeSwiftSubscript(
  node: SyntaxNode,
  signatures: SwiftIndexSignature[],
): CaptureMatch | null {
  const typeDecl = subscriptTypeDeclaration(node);
  if (typeDecl === null) return null;

  const parameters = node.namedChildren.filter((child) => child.type === 'parameter');
  const possible = operandParameters(parameters);
  if (possible === null) return null;
  const owner = swiftEnclosingTypeName(node);
  if (owner === null) return null;

  const match: Record<string, Capture> = {
    '@declaration.method': nodeToCapture('@declaration.method', node),
    '@declaration.name': syntheticCapture('@declaration.name', node, SWIFT_SUBSCRIPT_MEMBER),
    '@declaration.qualified_name': syntheticCapture(
      '@declaration.qualified_name',
      node,
      `${canonicalName(owner)}.${SWIFT_SUBSCRIPT_MEMBER}`,
    ),
  };
  attachArityMetadata(match, node);
  const operand = singleOperandType(possible);
  const modifiers =
    node.namedChildren.find((child) => child.type === 'modifiers')?.namedChildren ?? [];
  const extensionResult =
    swiftDeclarationKind(typeDecl) === 'extension' ? subscriptReturnType(node)?.text : undefined;
  signatures.push({
    line: node.startPosition.row + 1,
    column: node.startPosition.column,
    operand,
    form: subscriptForm(parameters),
    access: subscriptAccess(node, typeDecl),
    contextual: subscriptNeedsContext(node, typeDecl, modifiers),
    ...(extensionResult && { extensionResult }),
    overrides: modifiers.some((m) => m.text === 'override'),
  });
  const element = swiftSubscriptElementType(node, typeDecl);
  if (element !== undefined) {
    match['@declaration.return-type'] = syntheticCapture('@declaration.return-type', node, element);
  }
  return match;
}

/** What an enclosing declaration's access does to a member's access so far. */
function accessUnder(access: string, node: SyntaxNode, decl: SyntaxNode): string {
  const enclosing = swiftDeclaredAccess(decl);
  if (swiftDeclarationKind(decl) === 'extension') {
    // An extension supplies a default, not an upper bound on its members.
    const explicit = node.namedChildren
      .find((child) => child.type === 'modifiers')
      ?.namedChildren.some((modifier) => modifier.type === 'visibility_modifier');
    return explicit ? access : enclosing;
  }
  if (enclosing === 'private' || enclosing === 'fileprivate') {
    return access !== 'private' ? 'fileprivate' : access;
  }
  if (enclosing === 'internal' && (access === 'package' || access === 'public')) return 'internal';
  if (enclosing === 'package' && access === 'public') return 'package';
  return access;
}

function subscriptAccess(node: SyntaxNode, typeDecl: SyntaxNode): SwiftIndexSignature['access'] {
  const declared = swiftDeclaredAccess(node);
  let access = declared === 'open' ? 'public' : declared;
  for (
    let decl: SyntaxNode | null = typeDecl;
    decl !== null;
    decl = findEnclosingTypeDeclaration(decl)
  ) {
    access = accessUnder(access, node, decl);
  }
  return access === 'public' ||
    access === 'package' ||
    access === 'private' ||
    access === 'fileprivate'
    ? access
    : 'internal';
}

function isStaticSwiftSubscript(node: SyntaxNode): boolean {
  return node.namedChildren.some(
    (child) =>
      child.type === 'modifiers' &&
      child.namedChildren.some(
        (modifier) =>
          modifier.type === 'property_modifier' &&
          (modifier.text === 'static' || modifier.text === 'class'),
      ),
  );
}

/**
 * The declaration kinds whose subscripts an index on the type can select. The
 * Swift grammar parses `class`, `struct`, `enum`, `actor` and `extension` all as
 * a `class_declaration`, told apart by its `declaration_kind` field. A protocol
 * is a separate `protocol_declaration`: its subscripts are requirements, not
 * implementations, so they are never recorded.
 *
 * Extension subscripts are recorded without a return type (see
 * `swiftSubscriptElementType`). The Swift resolver's workspace-owner pass
 * stamps them onto the extended type, so they count as overloads there and
 * make the index step decline rather than pick the type body's subscript.
 */
const SUBSCRIPT_OWNER_KINDS: ReadonlySet<string> = new Set([
  'class',
  'struct',
  'enum',
  'actor',
  'extension',
]);

function swiftDeclarationKind(typeDecl: SyntaxNode): string | undefined {
  return typeDecl.childForFieldName('declaration_kind')?.text;
}

function extendsNongenericFileType(extension: SyntaxNode): boolean {
  const name = extension.childForFieldName('name')?.text;
  if (!name || extension.parent?.type !== 'source_file') return false;
  const types = extension.parent.namedChildren.filter(
    (n) =>
      n.type === 'class_declaration' &&
      swiftDeclarationKind(n) !== 'extension' &&
      n.childForFieldName('name')?.text === name,
  );
  return types.length === 1 && !types[0].namedChildren.some((c) => c.type === 'type_parameters');
}

function declaresGenericOperand(node: SyntaxNode): boolean {
  const names = enclosingGenericNames(node);
  return node.namedChildren.some(
    (child) =>
      child.type === 'type_parameters' || (child.type === 'parameter' && mentionsAny(child, names)),
  );
}

function enclosedByContext(node: SyntaxNode, typeDecl: SyntaxNode): boolean {
  for (let cur: SyntaxNode | null = node; cur !== null; cur = cur.parent) {
    if (cur.type === 'function_declaration' || cur.type === 'lambda_literal') return true;
    if (
      cur !== node &&
      cur !== typeDecl &&
      swiftDeclarationKind(cur) === 'extension' &&
      !extendsNongenericFileType(cur)
    )
      return true;
    if (
      cur.namedChildren.some(
        (child) =>
          child.type === 'type_constraints' ||
          (child.type === 'modifiers' && child.namedChildren.some((m) => m.type === 'attribute')),
      )
    )
      return true;
  }
  return false;
}

function getterNeedsContext(node: SyntaxNode): boolean {
  const getter = node.namedChildren
    .find((child) => child.type === 'computed_property')
    ?.namedChildren.find((child) => child.type === 'computed_getter');
  return (
    getter?.namedChildren.some(
      (child) =>
        child.type === 'attribute' ||
        child.type === 'modifiers' ||
        (child.type === 'getter_specifier' &&
          child.children.some((c) => c.type === 'async' || c.type === 'throws')),
    ) === true
  );
}

/** Could an isolation, availability, generic or accessor requirement decide this access? */
function subscriptNeedsContext(
  node: SyntaxNode,
  typeDecl: SyntaxNode,
  modifiers: readonly SyntaxNode[],
): boolean {
  if (
    swiftDeclarationKind(typeDecl) === 'actor' &&
    !modifiers.some((m) => m.text === 'nonisolated')
  )
    return true;
  if (declaresGenericOperand(node)) return true;
  if (enclosedByContext(node, typeDecl)) return true;
  return getterNeedsContext(node);
}

/** Preserve a concrete return spelling separately from the evidence that a
 * particular use may select this member. */
function swiftSubscriptElementType(node: SyntaxNode, typeDecl: SyntaxNode): string | undefined {
  if (swiftDeclarationKind(typeDecl) === 'extension') return undefined;
  if (node.namedChildren.some((child) => child.type === 'type_parameters')) return undefined;
  const returnType = subscriptReturnType(node);
  if (returnType === null || mentionsAny(returnType, enclosingGenericNames(node))) return undefined;
  const text = returnType.text.trim();
  return text === '' ? undefined : text;
}

/** The type node after a subscript's `->`, or null. */
function subscriptReturnType(node: SyntaxNode): SyntaxNode | null {
  let afterArrow = false;
  for (const child of node.children) {
    if (child === null) continue;
    if (afterArrow && child.isNamed) return child;
    if (child.type === '->') afterArrow = true;
  }
  return null;
}

/** `Self` plus the generic parameter names declared by every declaration enclosing `node`. */
function enclosingGenericNames(node: SyntaxNode): Set<string> {
  const names = new Set<string>(['Self']);
  for (let cur: SyntaxNode | null = node.parent; cur !== null; cur = cur.parent) {
    for (const child of cur.namedChildren) {
      if (child.type === 'type_parameters') addTypeParameterNames(child, names);
    }
  }
  return names;
}

function addTypeParameterNames(typeParameters: SyntaxNode, into: Set<string>): void {
  for (const parameter of typeParameters.namedChildren) {
    const name = parameter.namedChildren.find((part) => part.type === 'type_identifier');
    if (name !== undefined) into.add(name.text);
  }
}

/** Whether any type name inside `typeNode` is one of `names`. */
function mentionsAny(typeNode: SyntaxNode, names: ReadonlySet<string>): boolean {
  let found = false;
  walkNamedTree(typeNode, (child) => {
    if (child.type === 'type_identifier' && names.has(child.text)) found = true;
  });
  return found;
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

// Like a free call on the right of '+', the parser can attach '.member()'
// to the entire sum. A parenthesized sum has its own tuple_expression node.
function narrowAdditiveMember(
  grouped: Record<string, Capture>,
  nodes: Record<string, SyntaxNode>,
  source: string,
): void {
  const receiver = nodes['@reference.receiver'];
  const call = nodes['@reference.call.member'];
  if (!call || !receiver) return;
  const direct = receiver.type === 'additive_expression';
  const rhs = direct ? receiver.childForFieldName('rhs') : swiftAdditiveIndexBase(receiver);
  if (!rhs) return;
  const start = nodeToCapture('@reference.receiver', rhs);
  const member = grouped['@reference.call.member'];
  if (direct) nodes['@reference.receiver'] = rhs;
  grouped['@reference.receiver'] = {
    ...start,
    text: source.slice(rhs.startIndex, receiver.endIndex),
    range: {
      ...grouped['@reference.receiver'].range,
      startLine: start.range.startLine,
      startCol: start.range.startCol,
    },
  };
  grouped['@reference.call.member'] = {
    ...member,
    text: source.slice(rhs.startIndex, call.endIndex),
    range: { ...member.range, startLine: start.range.startLine, startCol: start.range.startCol },
  };
}

function prepareSwiftCall(
  grouped: Record<string, Capture>,
  nodeMap: Record<string, SyntaxNode>,
  sourceText: string,
): boolean {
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
  narrowAdditiveMember(grouped, nodeMap, sourceText);
  const call = nodeMap['@reference.repeated-element'];
  if (!call) return true;
  const receiver = swiftRepeatedElementSubscript(call);
  // Recovery requires a plausible element index and the right unwrap depth.
  // A dynamic operand still produces a call, with a truncated receiver chain.
  if (!receiver || !swiftElementIndexOperand(receiver) || !swiftOptionalIndexAllowed(receiver))
    return false;
  const start = nodeToCapture('@reference.receiver', receiver);
  const member = nodeToCapture('@reference.call.member', call);
  grouped['@reference.receiver'] = start;
  grouped['@reference.call.member'] = {
    ...member,
    text: sourceText.slice(receiver.startIndex, call.endIndex),
    range: { ...member.range, startLine: start.range.startLine, startCol: start.range.startCol },
  };
  nodeMap['@reference.receiver'] = receiver;
  nodeMap['@reference.call.member'] = call;
  delete grouped['@reference.repeated-element'];
  return true;
}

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
  const bindingRegions = new Set<string>();
  const optionalStatements = new Set<number>();
  const indexSignatures: SwiftIndexSignature[] = [];
  const nominalIndices: SwiftNamedOptionalIndex[] = [];
  const overloadLabels = beginSwiftOverloadLabelCapture(filePath);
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

    if (!prepareSwiftCall(grouped, nodeMap, sourceText)) continue;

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
      synthesizeSwiftReceiverChain(grouped, nodeMap['@reference.receiver'], nominalIndices);
      out.push(grouped); // defensive fallback
      continue;
    }

    // ── Optional bindings: if-let / guard-let. Synthesize a
    // @type-binding.constructor (name → callee); chain-follow resolves
    // the callee to its return type. ─────────────────────────────────
    if (grouped['@optional.binding'] !== undefined) {
      const stmtNode = nodeIfType(nodeMap['@optional.binding'], 'if_statement', 'guard_statement');
      if (stmtNode && !optionalStatements.has(stmtNode.id)) {
        optionalStatements.add(stmtNode.id);
        for (const synth of synthesizeOptionalBindings(stmtNode, bindingRegions)) out.push(synth);
      }
      continue;
    }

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

    if (grouped['@type-binding.annotation'] !== undefined) {
      const annotation = nodeMap['@type-binding.annotation']?.namedChildren.find(
        (child) => child.type === 'type_annotation',
      );
      const spelling = annotation?.namedChildren.find(
        (child) => child.type === 'user_type' || child.type === 'optional_type',
      );
      if (spelling !== undefined && spelling.text !== grouped['@type-binding.type']?.text) {
        grouped['@type-binding.declared-spelling'] = nodeToCapture(
          '@type-binding.declared-spelling',
          spelling,
        );
      }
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
      synthesizeSwiftReceiverChain(grouped, nodeMap['@reference.receiver'], nominalIndices);
      out.push(grouped);
      continue;
    }

    // ── Subscripts (#4461): a `subscript` method def, or nothing. ─────
    if (grouped['@declaration.subscript'] !== undefined) {
      const subscriptNode = nodeIfType(nodeMap['@declaration.subscript'], 'subscript_declaration');
      const synth =
        subscriptNode === null ? null : synthesizeSwiftSubscript(subscriptNode, indexSignatures);
      if (synth !== null) out.push(synth);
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
        // Free functions and members use the same external-label syntax.
        captureSwiftParameterLabels(overloadLabels, declNode, grouped[ownerTag].range);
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
      synthesizeSwiftReceiverChain(grouped, nodeMap['@reference.receiver'], nominalIndices);
      out.push(grouped);

      const recvNode = nodeIfType(nodeMap['@scope.function'], ...RECEIVER_NODE_TYPES);
      if (recvNode !== null) {
        for (const synth of synthesizeSwiftReceiverBinding(recvNode)) out.push(synth);
      }
      const sigNode = nodeIfType(nodeMap['@scope.function'], ...FUNCTION_NODE_TYPES);
      if (sigNode !== null) {
        for (const synth of synthesizeSwiftSignatureBindings(sigNode, bindingRegions))
          out.push(synth);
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
        if (callTag !== '@reference.call.constructor') {
          captureSwiftArgumentLabels(overloadLabels, callNode, grouped[callTag].range);
        }
        grouped['@reference.arity'] = syntheticCapture(
          '@reference.arity',
          callNode,
          String(countCallArguments(callNode)),
        );
      }
    }

    synthesizeSwiftReceiverChain(grouped, nodeMap['@reference.receiver'], nominalIndices);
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
  recordSwiftNameFacts(filePath, tree.rootNode, indexSignatures, wrappers, nominalIndices);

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
/** Synthesize a `@type-binding.constructor` for EACH clause of an
 *  if-let / guard-let optional binding:
 *    `if let u = getUser()` → one binding `u: getUser`
 *    `if let a = makeA(), let b = makeB()` → two bindings `a: makeA`, `b: makeB`
 *  (chain-follow resolves each callee → its return type).
 *
 *  The statement has a FLAT child list (verified, tree-sitter-swift 0.7.1):
 *  each clause is `value_binding_pattern` · `simple_identifier` (the bound
 *  name) · `=` · value, where value is a `call_expression` directly, or an
 *  `await_expression` / `try_expression` wrapping one. NOTE: every bound
 *  name carries the `bound_identifier` field, but `childForFieldName`
 *  returns only the FIRST — so we walk the children in order instead.
 *
 *  Clauses whose value isn't a call (`if let a = optionalVar`) are skipped
 *  WITHOUT consuming the following clause's call. Each constructor is visible only
 *  in the part of the statement reached when its condition succeeds. `if_statement`
 *  and `guard_statement` share this shape and are handled identically. */
function synthesizeOptionalBindings(stmtNode: SyntaxNode, regions: Set<string>): CaptureMatch[] {
  const out: CaptureMatch[] = [];

  // State machine over the flat clause list. `pendingName` is the bound
  // name of the clause currently awaiting its value; `awaitingName` is set
  // right after a `value_binding_pattern` so the next `simple_identifier`
  // is taken as the name (not as a value).
  let pendingName: SyntaxNode | null = null;
  let awaitingName = false;

  for (const child of stmtNode.children) {
    // The clause list ends at the body / else / statements.
    if (child.type === 'statements' || child.type === '{' || child.text === 'else') break;

    if (child.type === 'value_binding_pattern') {
      // A new clause begins; any prior clause whose value never arrived was
      // a non-call clause — drop it without consuming this one.
      pendingName = null;
      awaitingName = true;
      continue;
    }

    if (awaitingName && child.type === 'simple_identifier') {
      pendingName = child;
      awaitingName = false;
      continue;
    }

    if (pendingName === null || child.text === '=' || child.text === ',') continue;

    // First non-`=` node after the name is the clause value. Take a binding
    // only when it's a call; clear pendingName either way so a non-call
    // clause doesn't steal the next clause's call.
    const callee = optionalBindingCallee(child);
    if (callee !== null) {
      out.push(...optionalConstructorBindings(stmtNode, pendingName, callee, regions));
    }
    pendingName = null;
  }

  return out;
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
  return m;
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
