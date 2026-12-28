/**
 * Configurable AST-to-`@callable-flow.*` capture synthesis.
 *
 * The traversal is language-neutral: providers supply their grammar's node
 * vocabulary and the small semantic callbacks (true-reference bindings,
 * callable signatures, protocol invocation names). The central extractor
 * never sees a parser node and shared ingestion code never branches on a
 * language name.
 *
 * ## The cell/site model
 *
 * A *cell* is a named storage location that may hold a callable — a variable,
 * parameter, field or pointer, canonicalized to a binding key by the scope
 * tree. A *site* is one observed fact about cells, emitted here as a capture
 * match and consumed by `passes/callable-value-flow.ts`, which runs them to a
 * fixpoint. The site kinds (`CallableFlowSite`) are:
 *
 * - `seed` — a cell acquires a named callable: `f = target`. Carries
 *   `@callable-flow.target-name`, the name the pass resolves against.
 * - `copy` / `alias` — a cell takes another cell's contents, so targets flow
 *   between them.
 * - `address` / `store` / `load` — indirection through a pointer cell.
 * - `formal` — a parameter cell of a known function, by index.
 * - `argument` — a callable passed at a call site, binding to that `formal`.
 * - `invoke` — a call THROUGH a cell (`f()`), the site that ultimately becomes
 *   a `CALLS` edge once the cell's target set is known.
 *
 * ## The anonymous-callable convention
 *
 * A closure literal has no name to resolve against, so a `seed` whose source
 * is an anonymous callable takes its **destination's** name as
 * `@callable-flow.target-name` — `val f = { }` seeds "the cell `f` holds the
 * callable named `f`". That is deliberately self-referential and only resolves
 * because the binding itself is a callable target: `buildGraphTargetIndex`
 * admits it on the label of the graph node it resolves to, which #2687 makes a
 * `Function` for exactly this construct. Languages whose closure binding does
 * NOT emit a callable graph node get no resolution from the convention alone
 * (#2693).
 *
 * ## Adding a language
 *
 * Supply `CallableFlowCaptureOptions` from `<lang>/captures.ts` and call
 * `synthesizeCallableFlowCaptures`. Two recurring traps:
 *
 * - A **fieldless** assignment/binding node decomposes to nothing under the
 *   shared `left`/`name`/`value` fallback in `assignmentParts`. Supply
 *   `extractAssignment` (Kotlin's `assignment`, Dart's
 *   `initialized_identifier`). Returning `undefined` falls back to the shared
 *   path, so one callback can handle the odd node and leave the rest alone.
 * - A **fieldless or oddly-fielded** `??`/`?:`/elvis/ternary node is invisible
 *   to the shared branch expansion, so only one operand (if any) flows.
 *   Supply `valueAlternatives` (Kotlin's `elvis_expression`, Swift's
 *   `nil_coalescing_expression`, Dart's `if_null_expression`, Python's
 *   `conditional_expression`); return `[node]` to keep a statement-bodied
 *   `if` opaque (Ruby).
 * - A binding needs a `SymbolDefinition` for the pass to attach to. Captures
 *   alone are not enough: without a `@declaration.*` for the bound name, the
 *   seed has no cell to key on.
 *
 * `c/captures.ts` is the fullest worked example (pointers, signatures,
 * overload selection); `dart/captures.ts` the smallest interesting one.
 */

import type { CaptureMatch, ParameterTypeClass } from 'gitnexus-shared';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from './ast-helpers.js';
import type { NamedTree } from './named-tree.js';

export interface CallableCaptureSignature {
  readonly parameterCount?: number;
  readonly parameterTypes?: readonly string[];
  readonly parameterTypeClasses?: readonly ParameterTypeClass[];
  readonly isConst?: boolean;
}

export interface CallableFlowCaptureOptions {
  readonly functionNodeTypes: ReadonlySet<string>;
  readonly callNodeTypes: ReadonlySet<string>;
  readonly parameterListNodeTypes: ReadonlySet<string>;
  readonly parameterNodeTypes: ReadonlySet<string>;
  readonly bindingNodeTypes: ReadonlySet<string>;
  readonly assignmentNodeTypes: ReadonlySet<string>;
  readonly identifierNodeTypes: ReadonlySet<string>;
  /** Control-flow blocks do not introduce a new local-variable scope. */
  readonly functionScopedValueBindings?: boolean;
  /**
   * Declaration nodes whose callable type can contextually select an overload
   * at a later assignment (for example `void (*fp)(int); fp = target;`).
   */
  readonly callableSignatureDeclarationNodeTypes?: ReadonlySet<string>;
  /** Nodes that denote a named callable reference rather than a value read. */
  readonly callableReferenceNodeTypes?: ReadonlySet<string>;
  /** Member methods whose receiver itself is the callable object. */
  readonly callableProtocolMethods?: ReadonlySet<string>;
  /** Operators used for receiver-bound member-pointer invocation. */
  readonly memberPointerOperators?: ReadonlySet<string>;
  /** Provider fallback for member-pointer syntax a grammar recovers as ERROR nodes. */
  readonly memberPointerParts?: (node: SyntaxNode) =>
    | {
        readonly receiver: SyntaxNode;
        readonly member: SyntaxNode;
        readonly operator: string;
      }
    | undefined;
  readonly functionName?: (node: SyntaxNode) => string | undefined;
  /** Map grammar-specific split signature/body shapes to one lexical owner. */
  readonly lexicalFunctionOwner?: (node: SyntaxNode) => SyntaxNode | undefined;
  readonly parameterPassingMode?: (
    parameter: SyntaxNode,
  ) => 'value' | 'reference' | 'pointer' | 'callable-object';
  readonly isTrueReferenceBinding?: (container: SyntaxNode, destination: SyntaxNode) => boolean;
  readonly expectedSignature?: (
    container: SyntaxNode,
    destination: SyntaxNode,
  ) => CallableCaptureSignature | undefined;
  readonly normalizeQualifiedName?: (raw: string) => string;
  /**
   * Provider-owned assignment decomposition. May return MULTIPLE pairs for
   * one node — Go's multi-value `a, b := f, g` pairs positionally; the
   * shared field fallback would cross-wire first-LHS with last-RHS (#2522
   * review). Returning an empty array means "recognized, but emit nothing"
   * (e.g. a multi-return call RHS with mismatched arity).
   */
  readonly extractAssignment?: (
    node: SyntaxNode,
  ) =>
    | { readonly destination: SyntaxNode; readonly source: SyntaxNode }
    | readonly { readonly destination: SyntaxNode; readonly source: SyntaxNode }[]
    | undefined;
  readonly extractFunctionParameters?: (node: SyntaxNode) => readonly SyntaxNode[] | undefined;
  /** Identify the binding for the entire argument. Return undefined for patterns that
   * only bind parts of it. Its slot still counts toward later parameter positions. */
  readonly extractParameterBinding?: (parameter: SyntaxNode) => SyntaxNode | undefined;
  /**
   * Provider-owned call-argument extraction, for grammars whose call node
   * carries its arguments as DIRECT children with no argument-list wrapper
   * (tree-sitter-zig's `call_expression`). Without a wrapper node the shared
   * `arguments`/`parameterListNodeTypes` lookup finds nothing, so every
   * `argument` fact is lost. Returning `undefined` falls back to the shared
   * path (mirrors `extractFunctionParameters`).
   */
  readonly extractCallArguments?: (call: SyntaxNode) => readonly SyntaxNode[] | undefined;
  readonly extractCallCallee?: (node: SyntaxNode) => SyntaxNode | undefined;
  readonly isCallNode?: (node: SyntaxNode) => boolean;
  /**
   * Languages where a bare, receiver-less, paren-less name in value position
   * is a CALL, not a reference (Ruby: `action = process` invokes `process`
   * and stores its return). When true, a bare name that is not a provably
   * local value binding and not an explicit reference form (`method(:x)`,
   * lambda/proc) emits NO flow fact — treating it as a callable minted CALLS
   * edges to methods that were merely invoked (#2522 review).
   */
  readonly bareNamesAreCalls?: boolean;
  readonly callSiteNode?: (node: SyntaxNode) => SyntaxNode | undefined;
  /** A call or construction whose result is the callable it was given, such as a cast. */
  readonly returnsItsCallable?: (node: SyntaxNode) => boolean;
  /** Emit a canonical call ReferenceSite when the provider query omits variable calls. */
  readonly emitCanonicalInvokeReference?: boolean;
  readonly extractCallableReference?: (node: SyntaxNode) =>
    | {
        readonly name: string;
        readonly anchor: SyntaxNode;
        readonly qualifiedName?: string;
      }
    | undefined;
  /**
   * Provider-owned branches of a value-selecting expression (#3354). The
   * shared rule only knows the field shapes `left`/`operator`/`right` (with a
   * `??`/`||`/`or` operator) and `condition`/`consequence`/`alternative`; a
   * grammar that spells the same construct differently (fieldless children,
   * `value`/`if_nil`, `first`/`second`, a ternary without a `condition`
   * field) supplies the branches here. Each returned branch is expanded again,
   * so chains work. Returning `[node]` means "recognized, but opaque": the
   * whole expression stays one source, which is how a provider keeps the
   * shared ternary rule off a statement-bodied `if` whose branches are
   * statement lists, not values. `undefined` falls back to the shared rule
   * (mirrors `extractAssignment`).
   */
  readonly valueAlternatives?: (node: SyntaxNode) => readonly SyntaxNode[] | undefined;
}

interface OperandSyntax {
  readonly name: string;
  readonly node: SyntaxNode;
  readonly indirection: number;
  readonly addressOf: boolean;
  readonly qualifiedName?: string;
  readonly wrapped?: boolean;
  readonly directDesignator: boolean;
  readonly callableReference: boolean;
  readonly anonymousCallable: boolean;
  readonly expressionKind:
    | 'binding'
    | 'callable-designator'
    | 'bound-member'
    | 'anonymous-callable';
}

interface AssignmentParts {
  readonly container: SyntaxNode;
  readonly destination: SyntaxNode;
  readonly source: SyntaxNode;
}

interface FunctionInfo {
  readonly node: SyntaxNode;
  readonly name: string;
  readonly parameters: readonly SyntaxNode[];
}

interface ValueBindingIndex {
  readonly assignmentRegionIdsByName: ReadonlyMap<string, ReadonlySet<number>>;
  /** A qualified assignment can initialize a pointer from another function.
   * Only the scope pass can decide which namespace owns that pointer. */
  readonly qualifiedStoreNames: Set<string>;
  /**
   * Regions holding a store whose destination is a MEMBER path (`o->run =
   * handler`, `self.f = target`), keyed by the member name. Only these gate a
   * member call as a field-stored-callable invoke: a plain-name binding
   * (`const release = deinit;` next to `self.slot.release()`) is not a store
   * into anybody's member cell.
   */
  readonly memberStoreRegionIdsByName: ReadonlyMap<string, ReadonlySet<number>>;
  readonly formalByOwner: ReadonlyMap<number | undefined, ReadonlySet<string>>;
  readonly formalNames: ReadonlySet<string>;
  readonly signatureByNameAndRegion: ReadonlyMap<
    string,
    ReadonlyMap<number, CallableCaptureSignature>
  >;
  /**
   * Every node id a visibility walk can stop at: the region ids of the three
   * maps above plus the formal owners. Any other ancestor fails every check,
   * so the walks jump from anchor to anchor instead of visiting it.
   */
  readonly anchorIds: ReadonlySet<number>;
  /**
   * Nearest anchor at-or-above a node, memoized for the whole file. Each
   * alternative of a long `a || b || …` chain starts its walk at a leaf as
   * deep as the chain is long; without the memo every leaf re-walked the same
   * spine to the root, so the chain cost grew quadratically in its length.
   */
  readonly nearestAnchorById: Map<number, SyntaxNode | null>;
  /** Reuse ownership walks when qualifying a call past a local binding. */
  readonly functionOwnerById: Map<number, SyntaxNode | null>;
  /**
   * Terminal identifier of every node a call argument's operand search
   * entered, memoized for the whole file (null: none). An argument that wraps
   * a function literal holds every call nested inside it, so without the memo
   * each nested call's argument searched the same body again and the search
   * grew quadratically in nesting depth.
   */
  readonly terminalIdentifierById: Map<number, SyntaxNode | null>;
  /**
   * Identifier leaves under every node the second-leaf search finished,
   * capped at 2 ("more than one"), memoized for the whole file. A call whose
   * callee is a call (`f()()()`) or an assignment whose value is an assignment
   * (`a = b = c`) holds the whole nest below it, so without the memo each
   * level counted the leaves of every level under it again.
   */
  readonly identifierLeavesById: Map<number, number>;
  /**
   * Parent of every named node, recorded by the one DFS. tree-sitter's
   * `parent` is not a pointer read: it re-descends from the root, so it costs
   * the node's depth, and a leaf of a long chain is as deep as the chain.
   */
  readonly parentById: ReadonlyMap<number, SyntaxNode>;
}

/**
 * Emit normalized flow captures in deterministic source order.
 *
 * One explicit DFS supplies all phases below. Query-backed emitters may still
 * perform their existing query walk; this helper never reparses and remains
 * linear in AST size (the scope-capture benchmark guards the scaling ratio).
 * That includes a value-selecting source: `valueAlternatives` expands a
 * chain iteratively into disjoint leaves, and each leaf's visibility walk
 * reuses the memoized anchor spine instead of re-walking to the root (the
 * `typescript-deep-chain` benchmark case guards that one).
 */
export function synthesizeCallableFlowCaptures(
  source: SyntaxNode | NamedTree,
  options: CallableFlowCaptureOptions,
): readonly CaptureMatch[] {
  const { nodes, parentById } = 'nodes' in source ? source : collectNodes(source);
  const functions = collectFunctions(nodes, parentById, options);
  const knownCallableNames = new Set(functions.map((fn) => fn.name));
  const assignments = collectAssignments(nodes, options);
  const valueBindings = buildValueBindingIndex(nodes, parentById, assignments, functions, options);

  const out: CaptureMatch[] = [];
  for (const assignment of assignments) {
    for (const source of valueAlternatives(assignment.source, options)) {
      emitAssignmentFact(
        { ...assignment, source },
        knownCallableNames,
        valueBindings,
        options,
        out,
      );
    }
  }
  for (const fn of functions) emitFormalFacts(fn, options, out);
  for (const node of nodes) {
    if (
      options.callNodeTypes.has(node.type) &&
      (options.isCallNode === undefined || options.isCallNode(node))
    ) {
      emitCallFacts(node, knownCallableNames, valueBindings, options, out);
    }
  }

  out.sort((a, b) => compareCaptures(firstCapture(a), firstCapture(b)));
  return out;
}

/** Providers without a shared walk need only the nodes and parents. */
function collectNodes(root: SyntaxNode) {
  const nodes: SyntaxNode[] = [];
  const parentById = new Map<number, SyntaxNode>();
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0) {
    const node = stack.pop()!;
    nodes.push(node);
    if (node.namedChildCount === 0) continue;
    const children = node.namedChildren;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child === null) continue;
      parentById.set(child.id, node);
      stack.push(child);
    }
  }
  return { nodes, parentById };
}

function collectFunctions(
  nodes: readonly SyntaxNode[],
  parentById: ReadonlyMap<number, SyntaxNode>,
  options: CallableFlowCaptureOptions,
): FunctionInfo[] {
  const out: FunctionInfo[] = [];
  for (const node of nodes) {
    if (!options.functionNodeTypes.has(node.type)) continue;
    const name = options.functionName?.(node) ?? defaultFunctionName(node, parentById, options);
    if (name === undefined || name.length === 0) continue;
    out.push({ node, name, parameters: functionParameters(node, options) });
  }
  return out;
}

function defaultFunctionName(
  node: SyntaxNode,
  parentById: ReadonlyMap<number, SyntaxNode>,
  options: CallableFlowCaptureOptions,
): string | undefined {
  const direct = node.childForFieldName('name');
  if (direct !== null) {
    const id = terminalIdentifier(direct, options);
    if (id !== undefined) return id.text;
  }
  const declarator = node.childForFieldName('declarator');
  if (declarator !== null) {
    const id = bindingIdentifier(declarator, options);
    if (id !== undefined) return id.text;
  }
  const parent = parentById.get(node.id) ?? node.parent;
  if (parent !== null && options.bindingNodeTypes.has(parent.type)) {
    const destination = assignmentParts(parent, options)[0]?.destination;
    if (destination !== undefined) return bindingIdentifier(destination, options)?.text;
  }
  return undefined;
}

function functionParameters(
  node: SyntaxNode,
  options: CallableFlowCaptureOptions,
): readonly SyntaxNode[] {
  const providerParameters = options.extractFunctionParameters?.(node);
  if (providerParameters !== undefined) return providerParameters;
  const explicit =
    node.childForFieldName('parameters') ??
    node.childForFieldName('parameter') ??
    findFirstDescendantOfTypes(node, options.parameterListNodeTypes);
  if (explicit === null) return [];
  const direct = explicit.namedChildren.filter(
    (child): child is SyntaxNode =>
      child !== null &&
      (options.parameterNodeTypes.has(child.type) ||
        (options.parameterListNodeTypes.has(explicit.type) &&
          bindingIdentifier(child, options) !== undefined)),
  );
  return direct;
}

function collectAssignments(
  nodes: readonly SyntaxNode[],
  options: CallableFlowCaptureOptions,
): AssignmentParts[] {
  const out: AssignmentParts[] = [];
  const seen = new Set<number>();
  for (const node of nodes) {
    if (!options.bindingNodeTypes.has(node.type) && !options.assignmentNodeTypes.has(node.type)) {
      continue;
    }
    if (seen.has(node.id)) continue;
    const parts = assignmentParts(node, options);
    if (parts.length === 0) continue;
    seen.add(node.id);
    out.push(...parts);
  }
  return out;
}

/** A provider can identify a literal member key without an identifier leaf. */
function assignedMemberName(assignment: AssignmentParts, options: CallableFlowCaptureOptions) {
  if (
    !options.assignmentNodeTypes.has(assignment.container.type) ||
    options.identifierNodeTypes.has(assignment.destination.type)
  )
    return;
  const reference = options.extractCallableReference?.(assignment.destination);
  return reference?.qualifiedName ? reference.name : undefined;
}

function buildValueBindingIndex(
  nodes: readonly SyntaxNode[],
  parentById: ReadonlyMap<number, SyntaxNode>,
  assignments: readonly AssignmentParts[],
  functions: readonly FunctionInfo[],
  options: CallableFlowCaptureOptions,
): ValueBindingIndex {
  const assignmentRegionIdsByName = new Map<string, Set<number>>();
  const memberStoreRegionIdsByName = new Map<string, Set<number>>();
  const formalByOwner = new Map<number | undefined, Set<string>>();
  const formalNames = new Set<string>();
  const signatureByNameAndRegion = new Map<string, Map<number, CallableCaptureSignature>>();
  const functionOwnerById = new Map<number, SyntaxNode | null>();
  const lexicalRegionById = new Map<number, SyntaxNode>();
  const terminalIdentifierById = new Map<number, SyntaxNode | null>();
  const add = (
    index: Map<number | undefined, Set<string>>,
    owner: number | undefined,
    name: string,
  ): void => {
    let names = index.get(owner);
    if (names === undefined) {
      names = new Set();
      index.set(owner, names);
    }
    names.add(name);
  };

  for (const assignment of assignments) {
    const destinationNames = new Set<string>();
    const destination = operandSyntax(assignment.destination, options, true);
    if (destination !== undefined) destinationNames.add(destination.name);
    // Member-path destinations (`o->run = handler`) store into the MEMBER's
    // name-cell — the seed fact is keyed on `run`, so the store must be
    // visible under that name too or the member-call invoke gate never sees
    // it (#2522 review, M3 ops-vtable pattern).
    const terminal = terminalIdentifier(assignment.destination, options, terminalIdentifierById);
    if (terminal !== undefined) destinationNames.add(terminal.text);
    // A destination whose binding identifier and terminal identifier are two
    // different nodes spans a member path (`o->run`, `self.slot.f`); a bare
    // name or a declarator (`void (*fp)(int)`) resolves both to the same leaf.
    const memberStoreName =
      assignedMemberName(assignment, options) ??
      (terminal !== undefined && terminal.id !== destination?.node.id ? terminal.text : undefined);
    const region = nearestLexicalRegion(
      assignment.container,
      parentById,
      lexicalRegionById,
      options,
    );
    const record = (
      index: Map<string, Set<number>>,
      name: string,
      includeOwner = options.functionScopedValueBindings === true,
    ): void => {
      let regionIds = index.get(name);
      if (regionIds === undefined) {
        regionIds = new Set();
        index.set(name, regionIds);
      }
      regionIds.add(region.id);
      if (includeOwner) {
        const owner = nearestFunctionOwner(
          assignment.container,
          parentById,
          functionOwnerById,
          options,
        );
        if (owner) regionIds.add(owner.id);
      }
    };
    for (const name of destinationNames) record(assignmentRegionIdsByName, name);
    // A block may write a member of a receiver declared outside it. Keep
    // the store visible for later reads. Resolution checks receiver identity.
    if (memberStoreName !== undefined) record(memberStoreRegionIdsByName, memberStoreName, true);
  }
  for (const fn of functions) {
    for (const parameter of fn.parameters) {
      const binding = parameterBinding(parameter, options);
      if (binding !== undefined) {
        add(formalByOwner, fn.node.id, binding.text);
        formalNames.add(binding.text);
      }
    }
  }
  for (const node of nodes) {
    if (options.callableSignatureDeclarationNodeTypes?.has(node.type) !== true) continue;
    const binding = bindingIdentifier(node, options);
    const signature = options.expectedSignature?.(node, node);
    if (binding === undefined || signature === undefined) continue;
    // Only callable-typed VARIABLE declarations (`void (*fp)(int);`) create
    // value cells — a plain function/method prototype (`void f(int);`)
    // declares a callee, not a value. A variable declarator interposes a
    // pointer/parenthesized declarator between the declaration and its
    // identifier; a prototype's identifier hangs directly off the function
    // declarator. Indexing prototypes here turned every call to a declared
    // function into an indirect invoke — and, with
    // `emitCanonicalInvokeReference`, minted a free-call reference that
    // bypassed the precise passes' two-phase/ambiguity suppression
    // (#2522 CI: eight cpp resolver tests gained a phantom edge).
    if (!bindingInterposesValueDeclarator(node, binding)) continue;
    const region = nearestLexicalRegion(node, parentById, lexicalRegionById, options);
    let byRegion = signatureByNameAndRegion.get(binding.text);
    if (byRegion === undefined) {
      byRegion = new Map();
      signatureByNameAndRegion.set(binding.text, byRegion);
    }
    byRegion.set(region.id, signature);
    if (options.functionScopedValueBindings === true) {
      const functionOwner = nearestFunctionOwner(node, parentById, functionOwnerById, options);
      if (functionOwner !== undefined) byRegion.set(functionOwner.id, signature);
    }
  }
  const anchorIds = new Set<number>();
  for (const index of [assignmentRegionIdsByName, memberStoreRegionIdsByName]) {
    for (const regionIds of index.values()) for (const id of regionIds) anchorIds.add(id);
  }
  for (const byRegion of signatureByNameAndRegion.values()) {
    for (const id of byRegion.keys()) anchorIds.add(id);
  }
  for (const owner of formalByOwner.keys()) if (owner !== undefined) anchorIds.add(owner);
  return {
    assignmentRegionIdsByName,
    qualifiedStoreNames: new Set(),
    memberStoreRegionIdsByName,
    formalByOwner,
    formalNames,
    signatureByNameAndRegion,
    anchorIds,
    parentById,
    functionOwnerById,
    nearestAnchorById: new Map(),
    terminalIdentifierById,
    identifierLeavesById: new Map(),
  };
}

/** A node the DFS did not reach (none in practice) falls back to tree-sitter. */
function parentOf(node: SyntaxNode, bindings: ValueBindingIndex): SyntaxNode | null {
  return bindings.parentById.get(node.id) ?? node.parent;
}

/**
 * The nearest anchor at-or-above `start` (see `ValueBindingIndex.anchorIds`),
 * or null when none is. Every node visited on the way is memoized, so across
 * one file each node's `parent` is taken at most once by these walks.
 */
function nearestAnchor(start: SyntaxNode | null, bindings: ValueBindingIndex): SyntaxNode | null {
  const visited: number[] = [];
  let node = start;
  let found: SyntaxNode | null = null;
  while (node !== null) {
    const cached = bindings.nearestAnchorById.get(node.id);
    if (cached !== undefined) {
      found = cached;
      break;
    }
    visited.push(node.id);
    if (bindings.anchorIds.has(node.id)) {
      found = node;
      break;
    }
    node = parentOf(node, bindings);
  }
  for (const id of visited) bindings.nearestAnchorById.set(id, found);
  return found;
}

/** True when a pointer/parenthesized declarator sits between the declaration
 *  and its binding identifier — the shape of a callable-typed variable, never
 *  of a plain prototype. Only C/C++ supply signature-declaration node types,
 *  so the type-name sniff stays scoped to those grammars. */
function bindingInterposesValueDeclarator(declaration: SyntaxNode, binding: SyntaxNode): boolean {
  let node: SyntaxNode | null = binding.parent;
  while (node !== null && node.id !== declaration.id) {
    if (node.type.includes('pointer') || node.type.includes('parenthesized')) return true;
    node = node.parent;
  }
  return false;
}

/**
 * The nearest function at-or-above `input`. `ownerById` memoizes the answer
 * (null: none) for every node a walk passed, and the walk reads the DFS's
 * parent links, so across one file each node is passed once. Nested
 * assignments (`(a := (b := ...))`) otherwise walked the same spine once per
 * level, and each native `parent` on it cost the node's depth again.
 */
function nearestFunctionOwner(
  input: SyntaxNode,
  parentById: ReadonlyMap<number, SyntaxNode>,
  ownerById: Map<number, SyntaxNode | null>,
  options: CallableFlowCaptureOptions,
): SyntaxNode | undefined {
  const providerOwner = options.lexicalFunctionOwner?.(input);
  if (providerOwner !== undefined) return providerOwner;
  const passed: number[] = [];
  let found: SyntaxNode | null = null;
  for (let node: SyntaxNode | null = input; node !== null; ) {
    const known = ownerById.get(node.id);
    if (known !== undefined) {
      found = known;
      break;
    }
    if (options.functionNodeTypes.has(node.type)) {
      found = node;
      break;
    }
    passed.push(node.id);
    node = parentById.get(node.id) ?? node.parent;
  }
  for (const id of passed) ownerById.set(id, found);
  return found ?? undefined;
}

/**
 * The nearest function or block strictly above `input`, else the outermost
 * node. Without a provider owner the answer is the same for `input` and for
 * every node the walk passes, so `regionById` memoizes it for all of them:
 * nested assignments (`a = b = c`) otherwise each walked the levels above.
 */
function nearestLexicalRegion(
  input: SyntaxNode,
  parentById: ReadonlyMap<number, SyntaxNode>,
  regionById: Map<number, SyntaxNode>,
  options: CallableFlowCaptureOptions,
): SyntaxNode {
  const providerOwner = options.lexicalFunctionOwner?.(input);
  // Native parent getters can traverse from the root, even for a one-hop
  // region lookup. Reuse the file walk's links as the visibility walk does.
  if (providerOwner !== undefined) {
    let node: SyntaxNode | null = parentById.get(input.id) ?? input.parent;
    while (node !== null) {
      if (node.id === providerOwner.id) return node;
      if (options.functionNodeTypes.has(node.type) || isLexicalRegionNode(node)) return node;
      node = parentById.get(node.id) ?? node.parent;
    }
    return providerOwner;
  }
  const passed: number[] = [];
  let below = input;
  let region = regionById.get(below.id);
  while (region === undefined) {
    passed.push(below.id);
    const parent: SyntaxNode | null = parentById.get(below.id) ?? below.parent;
    if (parent === null) region = below;
    else if (options.functionNodeTypes.has(parent.type) || isLexicalRegionNode(parent)) {
      region = parent;
    } else {
      below = parent;
      region = regionById.get(below.id);
    }
  }
  for (const id of passed) regionById.set(id, region);
  return region;
}

function isLexicalRegionNode(node: SyntaxNode): boolean {
  return /(?:^|_)(?:block|body|compound_statement|source_file|program|module|script)(?:$|_)/.test(
    node.type,
  );
}

function isVisibleValueBinding(
  input: SyntaxNode,
  name: string,
  bindings: ValueBindingIndex,
  options: CallableFlowCaptureOptions,
): boolean {
  const assignmentRegionIds = bindings.assignmentRegionIdsByName.get(name);
  // A name absent from every value channel cannot become visible in an
  // ancestor. Avoid walking all named closures for each ordinary call.
  if (
    assignmentRegionIds === undefined &&
    !bindings.formalNames.has(name) &&
    !bindings.signatureByNameAndRegion.has(name)
  )
    return false;
  const providerOwner = options.lexicalFunctionOwner?.(input);
  if (
    providerOwner !== undefined &&
    (assignmentRegionIds?.has(providerOwner.id) === true ||
      bindings.formalByOwner.get(providerOwner.id)?.has(name) === true)
  ) {
    return true;
  }
  for (
    let node = nearestAnchor(input, bindings);
    node !== null;
    node = nearestAnchor(parentOf(node, bindings), bindings)
  ) {
    if (assignmentRegionIds?.has(node.id) === true) return true;
    if (
      options.functionNodeTypes.has(node.type) &&
      bindings.formalByOwner.get(node.id)?.has(name) === true
    ) {
      return true;
    }
  }
  if (bindings.formalByOwner.get(undefined)?.has(name) === true) return true;
  // A declared callable-typed binding (file-scope `void (*fp)(int);`) is a
  // value binding wherever its declaration is visible — its assignments may
  // live in OTHER functions (the init/register callback pattern), so
  // assignment regions alone under-approximate visibility and the cross-
  // function call emitted no invoke fact at all (#2522 review, H1).
  return visibleCallableSignature(input, name, bindings, options) !== undefined;
}

/**
 * Member-call gate: the member's name-cell was written by a visible MEMBER
 * store, or is a declared callable-typed binding (C struct field
 * `void (*cb)(int);`, whose stores may live in other functions). Plain-name
 * bindings and formals are deliberately NOT consulted — `x.f()` reads the
 * member `f` of `x`, not a same-named local, and gating on the local minted an
 * invoke through the wrong cell (a Zig `pub const release = deinit;` alias
 * turned `self.slot.release()` into a `deinit → deinit` self-loop).
 */
function isVisibleMemberStore(
  input: SyntaxNode,
  name: string,
  bindings: ValueBindingIndex,
  options: CallableFlowCaptureOptions,
): boolean {
  const regionIds = bindings.memberStoreRegionIdsByName.get(name);
  if (regionIds !== undefined) {
    const providerOwner = options.lexicalFunctionOwner?.(input);
    if (providerOwner !== undefined && regionIds.has(providerOwner.id)) return true;
    for (
      let node = nearestAnchor(input, bindings);
      node !== null;
      node = nearestAnchor(parentOf(node, bindings), bindings)
    ) {
      if (regionIds.has(node.id)) return true;
    }
  }
  return visibleCallableSignature(input, name, bindings, options) !== undefined;
}

function visibleCallableSignature(
  input: SyntaxNode,
  name: string,
  bindings: ValueBindingIndex,
  options: CallableFlowCaptureOptions,
): CallableCaptureSignature | undefined {
  const byRegion = bindings.signatureByNameAndRegion.get(name);
  if (byRegion === undefined) return undefined;
  const providerOwner = options.lexicalFunctionOwner?.(input);
  if (providerOwner !== undefined) {
    const signature = byRegion.get(providerOwner.id);
    if (signature !== undefined) return signature;
  }
  for (
    let node = nearestAnchor(input, bindings);
    node !== null;
    node = nearestAnchor(parentOf(node, bindings), bindings)
  ) {
    const signature = byRegion.get(node.id);
    if (signature !== undefined) return signature;
  }
  return undefined;
}

function assignmentParts(
  node: SyntaxNode,
  options: CallableFlowCaptureOptions,
): readonly AssignmentParts[] {
  const providerParts = options.extractAssignment?.(node);
  if (providerParts !== undefined) {
    const pairs = Array.isArray(providerParts) ? providerParts : [providerParts];
    return pairs.map((pair) => ({ container: node, ...pair }));
  }
  const destination =
    node.childForFieldName('left') ??
    node.childForFieldName('name') ??
    node.childForFieldName('pattern') ??
    node.childForFieldName('declarator') ??
    node.childForFieldName('target'); // Swift assignment
  const source =
    node.childForFieldName('right') ??
    node.childForFieldName('value') ??
    node.childForFieldName('initializer') ??
    node.childForFieldName('default_value') ??
    node.childForFieldName('result'); // Swift assignment

  // Declaration wrappers often contain the real initialized declarator one
  // level below (for example a declarator list).
  if (destination === null || source === null) {
    for (const child of node.namedChildren) {
      if (child === null || child.id === node.id) continue;
      if (!options.bindingNodeTypes.has(child.type)) continue;
      const nested = assignmentParts(child, options);
      if (nested.length > 0) return nested;
    }
  }
  if (destination === null || source === null) return [];
  return [{ container: node, destination, source }];
}

/** Operators whose result is one of their operands, not a computed value. */
const VALUE_SELECTING_OPERATORS = new Set(['??', '||', 'or']);

/**
 * Operators that yield their left operand when it is falsy and their right
 * operand otherwise. A falsy value is never a callable, so only the RIGHT
 * operand can be the callable that is later invoked. Where `&&` / `and`
 * yields a boolean instead (Java, C#, Go, Rust, C, C++, PHP, Zig), the
 * destination is not callable, so the flow never meets an invoke.
 */
const RIGHT_SELECTING_OPERATORS = new Set(['&&', 'and']);

/**
 * The operands a value-selecting expression can evaluate to (#3354):
 * `a ?? b`, `a || b`, `a or b`, and `c ? a : b` each yield one of their
 * branches, so each branch flows into the destination. `a && b` / `a and b`
 * can only yield a callable through `b`, so `x and f or g` reaches `f` and `g`.
 * Anything else is its own single alternative, which leaves every other
 * source shape untouched. A branch that is itself an operator expression
 * (`x.kind === f || g`) yields a computed value, so it contributes nothing.
 * `options.valueAlternatives` is consulted first for grammars whose shape the
 * field-based rule below cannot see.
 */
function valueAlternatives(
  node: SyntaxNode,
  options: CallableFlowCaptureOptions,
): readonly SyntaxNode[] {
  // Explicit stack, not recursion: `a || b || …` nests one level per operand,
  // so a generated keyword table thousands of operands long overflowed the
  // call stack (and re-copied every partial result at each level).
  const out: SyntaxNode[] = [];
  const pending: SyntaxNode[] = [node];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    const branches = valueBranches(current, options);
    if (branches === undefined) {
      // An operator branch is opaque, as the whole compound source was before
      // the fan-out: emitted alone, `x.kind === Handlers.run` becomes a seed
      // whose qualified text slices to receiver `Handlers`, member `run`.
      if (current === node || !isBinaryOperatorExpression(unwrapParentheses(current))) {
        out.push(current);
      }
      continue;
    }
    // Reverse push keeps the left-to-right branch order on output.
    for (let i = branches.length - 1; i >= 0; i--) {
      const branch = branches[i];
      if (branch !== undefined) pending.push(branch);
    }
  }
  return out;
}

/** One level of `valueAlternatives`: the branches `node` selects between, or
 *  undefined when it is opaque (its own single alternative). */
function valueBranches(
  node: SyntaxNode,
  options: CallableFlowCaptureOptions,
): readonly SyntaxNode[] | undefined {
  const inner = unwrapParentheses(node);
  const provided = options.valueAlternatives?.(inner);
  if (provided !== undefined) {
    return provided.length === 1 && provided[0]?.id === inner.id ? undefined : provided;
  }
  const consequence = inner.childForFieldName('consequence');
  const alternative = inner.childForFieldName('alternative');
  if (consequence !== null && alternative !== null && inner.childForFieldName('condition')) {
    return [consequence, alternative];
  }
  const left = inner.childForFieldName('left');
  const right = inner.childForFieldName('right');
  const operator = inner.childForFieldName('operator')?.type;
  if (left === null || right === null || !operator) return undefined;
  if (VALUE_SELECTING_OPERATORS.has(operator)) return [left, right];
  if (RIGHT_SELECTING_OPERATORS.has(operator)) return [right];
  return undefined;
}

function unwrapParentheses(node: SyntaxNode): SyntaxNode {
  let inner = node;
  while (inner.type.includes('parenthesized') && inner.namedChildCount === 1) {
    const child = inner.namedChild(0);
    if (child === null) break;
    inner = child;
  }
  return inner;
}

/**
 * True for an expression that computes a value from two operands (`a === b`,
 * `a + b`, `a is b`), which designates neither operand. Read from the same
 * field vocabulary as `valueBranches` rather than grammar type names: a
 * `left`/`right` pair, or an operator token (`operator`, Python's
 * `operators`, Swift's `op`) that follows the expression's start. A member
 * access that fields its `.` / `->` as `operator` (Ruby `call`, C/C++
 * `field_expression`) also fields its member name, so it stays a designator;
 * a unary `&f` / `*fp` leads with its operator and stays one too.
 */
function isBinaryOperatorExpression(node: SyntaxNode): boolean {
  if (node.childForFieldName('left') !== null && node.childForFieldName('right') !== null) {
    return true;
  }
  if (memberNameNode(node) !== null) return false;
  const operator =
    node.childForFieldName('operator') ??
    node.childForFieldName('operators') ??
    node.childForFieldName('op');
  return operator !== null && operator.startIndex > node.startIndex;
}

// A provider can normalize a member's spelling without fixing its value.
// A stored member still needs a copy from the assignment at the read.
function fixedCallableReference(
  source: OperandSyntax,
  stored: boolean,
  options: CallableFlowCaptureOptions,
) {
  if (!source.callableReference) return false;
  // A function literal defines a new value even when its declaration uses
  // the destination's qualified name. A later read must follow that store.
  return (
    !stored ||
    !source.qualifiedName ||
    options.functionNodeTypes.has(source.node.type) ||
    options.callableReferenceNodeTypes !== undefined
  );
}

function emitAssignmentFact(
  assignment: AssignmentParts,
  knownCallableNames: ReadonlySet<string>,
  valueBindings: ValueBindingIndex,
  options: CallableFlowCaptureOptions,
  out: CaptureMatch[],
): void {
  const written = operandSyntax(
    assignment.destination,
    options,
    options.bindingNodeTypes.has(assignment.container.type),
  );
  const source = operandSyntax(assignment.source, options, false, undefined, valueBindings);
  if (written === undefined || source === undefined) return;
  // A write to a qualified variable and an invocation of it must share
  // the declaring scope. An ordinary object field stays a member store.
  const destination = asValueBinding(written, assignment.destination, options);
  // An assignment (unlike a declaration) can write through a bare name
  // to an enclosing namespace. The scope pass checks its exact owner.
  if (
    destination.expressionKind === 'binding' &&
    options.assignmentNodeTypes.has(assignment.container.type) &&
    options.callableReferenceNodeTypes
  ) {
    valueBindings.qualifiedStoreNames.add(destination.name);
  }

  const signature =
    options.expectedSignature?.(assignment.container, assignment.destination) ??
    visibleCallableSignature(assignment.container, destination.name, valueBindings, options);
  const sourceIsValueBinding =
    isVisibleValueBinding(assignment.source, source.name, valueBindings, options) ||
    (source.expressionKind === 'bound-member' &&
      isVisibleMemberStore(assignment.source, source.name, valueBindings, options));
  if (
    options.bareNamesAreCalls === true &&
    source.directDesignator &&
    !source.callableReference &&
    !source.anonymousCallable &&
    !sourceIsValueBinding
  ) {
    // The RHS is the produced value of a call, not a reference to the callee.
    return;
  }
  const sourceIsKnownCallable =
    fixedCallableReference(source, sourceIsValueBinding, options) ||
    source.anonymousCallable ||
    (source.directDesignator &&
      !sourceIsValueBinding &&
      (knownCallableNames.has(source.name) ||
        source.qualifiedName !== undefined ||
        signature !== undefined));
  const flowSource = sourceIsKnownCallable ? asCallableDesignator(source) : source;

  // A call/constructor/composite result is not the function designator that
  // appears inside it. This guard must precede the store path: otherwise
  // `*slot = factory()` stores `factory` itself into `slot`.
  if (
    !source.directDesignator &&
    !sourceIsKnownCallable &&
    source.indirection === 0 &&
    !source.addressOf
  ) {
    return;
  }

  if (destination.indirection > 0) {
    out.push(
      binaryFact('store', assignment.container, 'pointer', destination, 'source', flowSource),
    );
    return;
  }
  if (source.addressOf && !sourceIsKnownCallable) {
    // An address of a value binding creates an abstract-cell edge. Addresses
    // of named callables are seeds instead (function designator semantics).
    if (sourceIsValueBinding) {
      out.push(
        binaryFact('address', assignment.container, 'destination', destination, 'source', source),
      );
    } else if (source.directDesignator) {
      // A declaration imported from another file is only visible after scope
      // finalization. Preserve both interpretations here: the address relation
      // supports pointer-to-pointer cells, while the copy lets the solver's
      // exact lexical/import lookup recognize `auto fp = &importedTarget`.
      out.push(
        binaryFact('address', assignment.container, 'destination', destination, 'source', source),
      );
      out.push(
        binaryFact('copy', assignment.container, 'destination', destination, 'source', source),
      );
    }
    return;
  }
  if (source.indirection > 0 && !sourceIsKnownCallable) {
    out.push(
      binaryFact('load', assignment.container, 'destination', destination, 'pointer', source),
    );
    return;
  }
  if (sourceIsKnownCallable) {
    const match: Record<string, ReturnType<typeof nodeToCapture>> = {
      '@callable-flow.seed': nodeToCapture('@callable-flow.seed', assignment.container),
      '@callable-flow.destination': operandCapture('@callable-flow.destination', destination),
      ...(destination.qualifiedName !== undefined
        ? operandMetadataCaptures('destination', destination)
        : {}),
      '@callable-flow.target': operandCapture('@callable-flow.target', flowSource),
      '@callable-flow.target-name': syntheticCapture(
        '@callable-flow.target-name',
        flowSource.node,
        flowSource.anonymousCallable ? destination.name : flowSource.name,
      ),
    };
    if (flowSource.qualifiedName !== undefined) {
      match['@callable-flow.target-qualified-name'] = syntheticCapture(
        '@callable-flow.target-qualified-name',
        flowSource.node,
        options.normalizeQualifiedName?.(flowSource.qualifiedName) ?? flowSource.qualifiedName,
      );
    }
    addSignatureCaptures(match, assignment.container, signature);
    out.push(match);
    return;
  }

  const kind = options.isTrueReferenceBinding?.(assignment.container, assignment.destination)
    ? 'alias'
    : 'copy';
  out.push(
    binaryFact(kind, assignment.container, 'destination', destination, 'source', flowSource),
  );
}

function parameterBinding(parameter: SyntaxNode, options: CallableFlowCaptureOptions) {
  return options.extractParameterBinding
    ? options.extractParameterBinding(parameter)
    : bindingIdentifier(parameter, options);
}

function emitFormalFacts(
  fn: FunctionInfo,
  options: CallableFlowCaptureOptions,
  out: CaptureMatch[],
): void {
  for (let index = 0; index < fn.parameters.length; index++) {
    const parameter = fn.parameters[index]!;
    const binding = parameterBinding(parameter, options);
    if (binding === undefined) continue;
    const mode = options.parameterPassingMode?.(parameter) ?? 'value';
    const match: Record<string, ReturnType<typeof nodeToCapture>> = {
      '@callable-flow.formal': nodeToCapture('@callable-flow.formal', fn.node),
      '@callable-flow.owner': syntheticCapture('@callable-flow.owner', fn.node, fn.name),
      '@callable-flow.binding': syntheticCapture('@callable-flow.binding', binding, binding.text),
      '@callable-flow.parameter-index': syntheticCapture(
        '@callable-flow.parameter-index',
        binding,
        String(index),
      ),
      '@callable-flow.passing-mode': syntheticCapture(
        '@callable-flow.passing-mode',
        parameter,
        mode,
      ),
    };
    addSignatureCaptures(match, parameter, options.expectedSignature?.(parameter, parameter));
    out.push(match);
  }
}

/** Only nonlocal bindings can supply a qualified callee. Skip over
 * unrelated locals and leave the exact owner lookup to the scope pass. */
function hasCalleeBinding(
  call: SyntaxNode,
  callee: OperandSyntax,
  bindings: ValueBindingIndex,
  options: CallableFlowCaptureOptions,
  unresolvedMember: boolean,
): boolean {
  // An opaque receiver cannot turn a member into a bare lexical call.
  // A provider can still identify the complete qualified callee.
  if (unresolvedMember && !callee.qualifiedName) return false;
  const { name } = callee;
  if (!callee.callableReference) return isVisibleValueBinding(call, name, bindings, options);
  if (bindings.qualifiedStoreNames.has(name)) return true;
  const assignments = bindings.assignmentRegionIdsByName.get(name);
  const signatures = bindings.signatureByNameAndRegion.get(name);
  if (!assignments && !signatures) return false;
  let node = nearestAnchor(call, bindings);
  while (node !== null) {
    if (countOperandNodeVisits) qualifiedAnchorVisits++;
    const owner = nearestFunctionOwner(
      node,
      bindings.parentById,
      bindings.functionOwnerById,
      options,
    );
    if (!owner && (assignments?.has(node.id) || signatures?.has(node.id))) return true;
    // No binding inside this function can supply a qualified name. Jump
    // past the whole function, even when every block shadows the callee.
    node = nearestAnchor(parentOf(owner ?? node, bindings), bindings);
  }
  return false;
}

/** Strip extras using the grammar's token boundaries. A comment can
 * contain separators, and a separator can precede the first identifier. */
function qualifiedTokens(node: SyntaxNode): string {
  const parts: string[] = [];
  const pending = [node];
  for (let part = pending.pop(); part; part = pending.pop()) {
    if (part.isExtra) continue;
    if (part.childCount === 0) parts.push(part.text);
    else {
      const children = part.children;
      for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
    }
  }
  return parts.join('');
}

function invokeBinding(
  callee: OperandSyntax,
  node: SyntaxNode,
  options: CallableFlowCaptureOptions,
  isBinding: boolean,
  knownCallableNames: ReadonlySet<string>,
): OperandSyntax {
  if (!isBinding)
    return knownCallableNames.has(callee.name) ? asCallableDesignator(callee) : callee;
  return asValueBinding(callee, node, options);
}

function asValueBinding(
  operand: OperandSyntax,
  node: SyntaxNode,
  options: CallableFlowCaptureOptions,
): OperandSyntax {
  // A provider can normalize a member expression for its spelling alone.
  // Only a declared reference syntax denotes a qualified variable here.
  if (!operand.callableReference || !options.callableReferenceNodeTypes) return operand;
  // A root-qualified reference may have just one identifier leaf.
  const written = operand.qualifiedName ?? coreOperandNode(node, options).text;
  const raw = written.includes('/') ? qualifiedTokens(coreOperandNode(node, options)) : written;
  return {
    ...operand,
    expressionKind: 'binding',
    qualifiedName: (options.normalizeQualifiedName?.(raw) ?? raw).replace(/\s+/g, ''),
  };
}

function emitCallFacts(
  call: SyntaxNode,
  knownCallableNames: ReadonlySet<string>,
  valueBindings: ValueBindingIndex,
  options: CallableFlowCaptureOptions,
  out: CaptureMatch[],
): void {
  const calleeNode =
    options.extractCallCallee?.(call) ??
    call.childForFieldName('function') ??
    call.childForFieldName('callee') ??
    call.childForFieldName('name') ??
    call.childForFieldName('method') ??
    call.firstNamedChild;
  if (calleeNode === null) return;

  const callSite = options.callSiteNode?.(call) ?? call;
  const args = callArguments(call, options);
  const member =
    directCallMemberParts(call, valueBindings, options) ??
    memberParts(calleeNode, valueBindings, options);
  const callee = operandSyntax(calleeNode, options, false, undefined, valueBindings);
  // A call/new/composite result is a produced value. Its terminal identifier
  // may be a visible value binding (`f(v)(2)` → `v`) but is not the callee
  // cell; treating it as one mints an outer invoke that shares a start
  // position with the inner call and drops the inner CALLS edge (#4739).
  // Subscripts (`tbl[i]()`) and identifier cells (`fn(2)`) stay eligible.
  const calleeIsValueBinding =
    callee !== undefined &&
    hasCalleeBinding(call, callee, valueBindings, options, member === null) &&
    !producesOtherValue(coreOperandNode(calleeNode, options), options);
  // A direct callee NAME exists only when the call spells its callee as a
  // designator (`f(x)`, `ns.f(x)`). A receiver-less member (Zig's decl
  // literal `.init(x)`, whose receiver is an inferred type) or a computed
  // callee names nothing the solver may seed by simple name — doing so
  // fanned each argument out to every same-named callable in the repo.
  const directCalleeName =
    member === undefined &&
    callee !== undefined &&
    callee.indirection === 0 &&
    callee.directDesignator &&
    !calleeIsValueBinding
      ? callee.name
      : undefined;
  // Read the call's text once, not once per argument: on a tree whose text is
  // read back through the parse callback, each read is a fresh copy of the
  // call, and 40,000 arguments held 40,000 copies.
  let callSiteText: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const rawSource = operandSyntax(args[index]!, options, false, valueBindings);
    if (rawSource === undefined) continue;
    // A call/constructor/composite result is a produced value, not a reference
    // to the terminal identifier inside the expression.
    if (!rawSource.directDesignator && rawSource.indirection === 0 && !rawSource.addressOf) {
      continue;
    }
    const sourceIsValueBinding = isVisibleValueBinding(
      args[index]!,
      rawSource.name,
      valueBindings,
      options,
    );
    if (
      options.bareNamesAreCalls === true &&
      rawSource.directDesignator &&
      !rawSource.callableReference &&
      !rawSource.anonymousCallable &&
      !sourceIsValueBinding
    ) {
      // Bare argument name = a call's produced value in this language.
      continue;
    }
    const sourceIsKnownCallable =
      rawSource.callableReference ||
      rawSource.anonymousCallable ||
      (rawSource.directDesignator &&
        !sourceIsValueBinding &&
        (knownCallableNames.has(rawSource.name) || rawSource.qualifiedName !== undefined));
    // Keep unresolved direct identifiers (not arbitrary expressions): imports
    // and cross-file callable bindings are only known after registry finalize.
    // The solver requires an exact callable lexical binding before propagating,
    // so ordinary value arguments remain inert.
    if (
      !sourceIsValueBinding &&
      !sourceIsKnownCallable &&
      !rawSource.directDesignator &&
      !rawSource.addressOf
    ) {
      continue;
    }
    const source = sourceIsKnownCallable ? asCallableDesignator(rawSource) : rawSource;
    out.push({
      '@callable-flow.argument': syntheticCapture(
        '@callable-flow.argument',
        callSite,
        (callSiteText ??= callSite.text),
      ),
      '@callable-flow.source': operandCapture('@callable-flow.source', source),
      ...operandMetadataCaptures('source', source),
      ...(source.indirection > 0
        ? {
            '@callable-flow.source-indirection': syntheticCapture(
              '@callable-flow.source-indirection',
              source.node,
              String(source.indirection),
            ),
          }
        : {}),
      ...(source.addressOf
        ? {
            '@callable-flow.source-address': syntheticCapture(
              '@callable-flow.source-address',
              source.node,
              'true',
            ),
          }
        : {}),
      '@callable-flow.parameter-index': syntheticCapture(
        '@callable-flow.parameter-index',
        args[index]!,
        String(index),
      ),
      ...(directCalleeName !== undefined
        ? {
            '@callable-flow.direct-callee-name': syntheticCapture(
              '@callable-flow.direct-callee-name',
              callee!.node,
              directCalleeName,
            ),
          }
        : {}),
    });
  }

  if (member) {
    if (
      member.operator !== undefined &&
      options.memberPointerOperators?.has(member.operator) === true
    ) {
      emitInvoke(
        callSite,
        member.member,
        'member-pointer',
        args.length,
        out,
        options,
        member.receiver,
      );
      return;
    }
    if (options.callableProtocolMethods?.has(member.member.name) === true) {
      emitInvoke(callSite, member.receiver, 'callable-object', args.length, out, options);
      return;
    }
    // Field-stored callables (`o->run = handler; o->run(1)` — the C ops-vtable
    // pattern): when a visible assignment wrote this member's name-cell, the
    // member call is an indirect invoke through that cell (#2522 review, M3).
    // Gated on the store so plain accessor calls (`map.get(x)`) stay inert;
    // Keep a dotted receiver on both ends of a store. A wrapper or an
    // indexed cell can instead name the binding inside the expression.
    if (isVisibleMemberStore(call, member.member.name, valueBindings, options)) {
      const stored = callee?.qualifiedName?.endsWith('.' + member.member.name)
        ? callee
        : member.member;
      emitInvoke(callSite, stored, 'indirect', args.length, out, options, member.receiver);
    }
    return;
  }

  if (callee === undefined) return;
  if (callee.indirection > 0 || calleeIsValueBinding) {
    const invokeCallee = invokeBinding(
      callee,
      calleeNode,
      options,
      calleeIsValueBinding,
      knownCallableNames,
    );
    emitInvoke(callSite, invokeCallee, 'indirect', args.length, out, options);
  }
}

function emitInvoke(
  call: SyntaxNode,
  callee: OperandSyntax,
  invocationKind: 'indirect' | 'member-pointer' | 'callable-object',
  arity: number,
  out: CaptureMatch[],
  options: CallableFlowCaptureOptions,
  receiver?: OperandSyntax,
): void {
  out.push({
    '@callable-flow.invoke': nodeToCapture('@callable-flow.invoke', call),
    '@callable-flow.callee': operandCapture('@callable-flow.callee', callee),
    ...operandMetadataCaptures('callee', callee),
    ...(callee.indirection > 0
      ? {
          '@callable-flow.callee-indirection': syntheticCapture(
            '@callable-flow.callee-indirection',
            callee.node,
            String(callee.indirection),
          ),
        }
      : {}),
    ...(receiver !== undefined
      ? {
          '@callable-flow.receiver': operandCapture('@callable-flow.receiver', receiver),
          ...operandMetadataCaptures('receiver', receiver),
        }
      : {}),
    '@callable-flow.invocation-kind': syntheticCapture(
      '@callable-flow.invocation-kind',
      call,
      invocationKind,
    ),
    '@callable-flow.arity': syntheticCapture('@callable-flow.arity', call, String(arity)),
  });
  if (invocationKind === 'member-pointer' && receiver !== undefined) {
    // Parenthesized member-pointer callees are not matched by the ordinary
    // member-call query shape.
    // Supply the same canonical callsite contract so the shared resolver can
    // exact-join this fact instead of trusting an unanchored/stale side fact.
    out.push({
      '@reference.call.member': nodeToCapture('@reference.call.member', call),
      '@reference.receiver': operandCapture('@reference.receiver', receiver),
      '@reference.name': operandCapture('@reference.name', callee),
      '@reference.arity': syntheticCapture('@reference.arity', call, String(arity)),
    });
  } else if (
    options.emitCanonicalInvokeReference === true &&
    (callee.expressionKind !== 'binding' ||
      callee.wrapped ||
      !callee.qualifiedName ||
      callee.qualifiedName === '.' + callee.name)
  ) {
    // Only direct multi-segment callees already carry a qualified reference.
    // A wrapper hides the designator from the ordinary call query.
    out.push({
      '@reference.call.free': nodeToCapture('@reference.call.free', call),
      '@reference.name': operandCapture('@reference.name', callee),
      '@reference.arity': syntheticCapture('@reference.arity', call, String(arity)),
    });
  }
}

function callArguments(
  call: SyntaxNode,
  options: CallableFlowCaptureOptions,
): readonly SyntaxNode[] {
  const providerArguments = options.extractCallArguments?.(call);
  if (providerArguments !== undefined) return providerArguments;
  const list =
    call.childForFieldName('arguments') ??
    call.childForFieldName('argument') ??
    call.namedChildren.find(
      (child): child is SyntaxNode =>
        child !== null && options.parameterListNodeTypes.has(child.type),
    ) ??
    findFirstDescendantOfTypes(call, options.parameterListNodeTypes) ??
    null;
  if (list === null) return [];
  if (options.parameterListNodeTypes.has(list.type)) {
    return list.namedChildren.filter(
      (child): child is SyntaxNode => child !== null && child.type !== 'comment',
    );
  }
  return [list];
}

function directCallMemberParts(
  call: SyntaxNode,
  bindings: ValueBindingIndex,
  options: CallableFlowCaptureOptions,
):
  | { readonly receiver: OperandSyntax; readonly member: OperandSyntax; readonly operator?: string }
  | undefined {
  const receiverNode = call.childForFieldName('object') ?? call.childForFieldName('receiver');
  const memberNode = call.childForFieldName('method') ?? call.childForFieldName('name');
  if (receiverNode === null || memberNode === null) return undefined;
  const receiver = operandSyntax(receiverNode, options, false, undefined, bindings);
  const member = operandSyntax(memberNode, options, false, undefined, bindings);
  return receiver === undefined || member === undefined ? undefined : { receiver, member };
}

/** A member with an unresolved operand returns null. Other expressions return undefined. */
function memberParts(
  input: SyntaxNode,
  bindings: ValueBindingIndex,
  options: CallableFlowCaptureOptions,
):
  | { readonly receiver: OperandSyntax; readonly member: OperandSyntax; readonly operator?: string }
  | null
  | undefined {
  const providerParts = options.memberPointerParts?.(input);
  if (providerParts !== undefined) {
    const receiver = operandSyntax(providerParts.receiver, options, false, undefined, bindings);
    const member = operandSyntax(providerParts.member, options, false, undefined, bindings);
    if (receiver !== undefined && member !== undefined) {
      return { receiver, member, operator: providerParts.operator };
    }
  }
  let node = input;
  for (let guard = 0; guard < 8; guard++) {
    const wrapped = wrappedExpression(node);
    if (wrapped === null) break;
    node = wrapped;
  }
  const receiverNode =
    node.childForFieldName('object') ??
    node.childForFieldName('argument') ??
    node.childForFieldName('receiver');
  // `member` is the field name tree-sitter grammars use when the receiver
  // field is `object` (Zig `field_expression`). It is only read once a
  // receiver field matched: the other grammars that expose a `member` field
  // (C/C++ `offsetof_expression`, JS `class_body`) carry no receiver field and
  // stay unaffected. Without it every `x.f(arg)` in such a grammar collapsed
  // to a DIRECT call named `f` and the flow solver fanned the argument out to
  // every same-named callable.
  const memberNode = memberNameNode(node);
  if (receiverNode === null || memberNode === null) return undefined;
  const receiver = operandSyntax(receiverNode, options, false, undefined, bindings);
  const member = operandSyntax(memberNode, options, false, undefined, bindings);
  if (receiver === undefined || member === undefined) return null;
  const operator = node.children.find(
    (child) =>
      options.memberPointerOperators?.has(child.type) === true ||
      options.memberPointerOperators?.has(child.text) === true,
  );
  return { receiver, member, ...(operator !== undefined ? { operator: operator.text } : {}) };
}

/** The member-name child of a member access, under the field names the
 *  grammars use for it. */
function memberNameNode(node: SyntaxNode): SyntaxNode | null {
  return (
    node.childForFieldName('property') ??
    node.childForFieldName('field') ??
    node.childForFieldName('method') ??
    node.childForFieldName('member')
  );
}

/**
 * `argumentOf` marks a call argument and carries the file's index: an
 * argument that is no designator is dropped by `emitCallFacts`, so this
 * returns undefined as soon as that is certain, and terminal identifiers come
 * from the file's memo.
 */
function operandSyntax(
  input: SyntaxNode,
  options: CallableFlowCaptureOptions,
  declarationBinding = false,
  argumentOf?: ValueBindingIndex,
  bindings: ValueBindingIndex | undefined = argumentOf,
): OperandSyntax | undefined {
  if (declarationBinding) {
    const binding = bindingIdentifier(input, options);
    if (binding === undefined) return undefined;
    return {
      name: binding.text,
      node: binding,
      indirection: 0,
      addressOf: false,
      directDesignator: false,
      callableReference: false,
      anonymousCallable: false,
      expressionKind: 'binding',
    };
  }
  const providerReference = options.extractCallableReference?.(input);
  if (providerReference !== undefined) {
    return {
      name: providerReference.name,
      node: providerReference.anchor,
      indirection: 0,
      addressOf: false,
      ...(providerReference.qualifiedName !== undefined
        ? { qualifiedName: providerReference.qualifiedName }
        : {}),
      directDesignator: true,
      callableReference: true,
      anonymousCallable: false,
      expressionKind:
        providerReference.qualifiedName === undefined ? 'callable-designator' : 'bound-member',
    };
  }
  let node = input;
  let indirection = 0;
  let addressOf = false;

  for (let guard = 0; guard < 16; guard++) {
    if (options.functionNodeTypes.has(node.type)) {
      return {
        name: '<anonymous>',
        node,
        indirection,
        addressOf,
        directDesignator: true,
        callableReference: true,
        anonymousCallable: true,
        expressionKind: 'anonymous-callable',
      };
    }
    const operator = unaryOperator(node);
    if (operator === '&') addressOf = true;
    if (operator === '*') indirection++;
    const wrapped = wrappedExpression(node);
    if (wrapped === null) break;
    node = wrapped;
  }

  const id = terminalIdentifier(node, options, bindings?.terminalIdentifierById);
  if (id === undefined) return undefined;
  const singleNameText = node.text.trim().replace(/^[\$@]+/, '');
  // A dropped argument (no designator, no indirection, no address-of) needs
  // no qualification check. A node whose text holds a bracket is a designator
  // only when that text IS its terminal identifier's (a qualified name has no
  // bracket), so a mismatch settles it here, before the second-leaf search
  // walks a function literal's body.
  if (
    argumentOf !== undefined &&
    indirection === 0 &&
    !addressOf &&
    !options.identifierNodeTypes.has(node.type) &&
    /[([{]/.test(node.text) &&
    singleNameText !== id.text
  ) {
    return undefined;
  }
  const isQualified =
    id.id !== node.id && hasMultipleIdentifierLeaves(node, options, bindings?.identifierLeavesById);
  const valueProducingExpression = isValueProducingExpression(node);
  return {
    name: id.text,
    node: id,
    indirection,
    addressOf,
    ...(isQualified ? { qualifiedName: node.text, wrapped: node.id !== input.id } : {}),
    directDesignator:
      options.identifierNodeTypes.has(node.type) ||
      (!isQualified && singleNameText === id.text) ||
      (isQualified && !valueProducingExpression && !/[([{]/.test(node.text)),
    callableReference: options.callableReferenceNodeTypes?.has(node.type) === true,
    anonymousCallable: false,
    expressionKind: isQualified
      ? 'bound-member'
      : options.callableReferenceNodeTypes?.has(node.type) === true
        ? 'callable-designator'
        : 'binding',
  };
}

function asCallableDesignator(operand: OperandSyntax): OperandSyntax {
  if (operand.expressionKind !== 'binding') return operand;
  return { ...operand, expressionKind: 'callable-designator' };
}

/** Strip paren/await/pointer wrappers so the remaining node is what
 *  `operandSyntax` classifies as the callee expression. */
function coreOperandNode(input: SyntaxNode, options: CallableFlowCaptureOptions): SyntaxNode {
  let node = input;
  for (let guard = 0; guard < 16; guard++) {
    if (options.functionNodeTypes.has(node.type)) return node;
    const wrapped = wrappedExpression(node);
    if (wrapped === null) break;
    node = wrapped;
  }
  return node;
}

/** A result that is not its own argument handed back, as a provider's cast or forward is. */
function producesOtherValue(node: SyntaxNode, options: CallableFlowCaptureOptions): boolean {
  return isValueProducingExpression(node) && options.returnsItsCallable?.(node) !== true;
}

/** Call/new/composite nodes yield a value; their inner identifier is not a callee cell. */
function isValueProducingExpression(node: SyntaxNode): boolean {
  return /call|invocation|creation|new_expression|composite_literal/.test(node.type);
}

function wrappedExpression(node: SyntaxNode): SyntaxNode | null {
  if (node.namedChildCount === 1) {
    const field =
      node.childForFieldName('argument') ??
      node.childForFieldName('expression') ??
      node.childForFieldName('value');
    if (field !== null && field.id !== node.id) return field;
  }
  // `await` is a wrapper, not a callee: tree-sitter-typescript parses
  // `await f<T>(x)` as `call_expression(function: await_expression(f), …)`,
  // and `await_expression` carries its operand without a field name, so the
  // field-based unwrap above misses it. Unwrapping keeps `f` a direct
  // designator (`direct-callee-name`), as it is for the un-awaited spelling.
  if (
    node.type.includes('await_expression') ||
    node.type.includes('parenthesized') ||
    node.type.includes('reference_expression') ||
    node.type.includes('pointer_expression') ||
    node.type.includes('unary_expression') ||
    node.type.includes('cast_expression')
  ) {
    return node.namedChild(node.namedChildCount - 1);
  }
  return null;
}

function unaryOperator(node: SyntaxNode): string | undefined {
  // For short operands, skip child wrappers when no operator is present.
  // Scanning entire nested arguments at every level would be quadratic.
  const raw = node.text;
  if (raw.length <= 64) {
    if (countOperandNodeVisits) operatorScanLength += raw.length;
    if (!raw.includes('&') && !raw.includes('*')) return undefined;
  }
  for (const child of node.children) {
    const text = child.text;
    if (text === '&' || text === '*') return text;
  }
  const trimmed = raw.trimStart();
  if (trimmed.startsWith('&')) return '&';
  if (trimmed.startsWith('*')) return '*';
  return undefined;
}

/**
 * For a subscript/index expression, the identifier of interest is always in
 * the container operand, never the index: `tbl[i] = h` must bind the cell
 * `tbl` (index-insensitive, Andersen-style), not the index variable `i` —
 * seeding `i` both pollutes a same-named formal and misses the later
 * `tbl[i]()` join (#2522 review). Field names cover the grammars that field
 * their subscript nodes; others keep the generic traversal.
 */
/** The container operand of a subscript node, per grammar. Exported because the
 *  receiver-chain walk needs the same per-grammar answer — two divergent field
 *  tables for one question is how a new grammar gets half-supported. */
export function subscriptBase(node: SyntaxNode): SyntaxNode | null {
  if (node.childForFieldName('index') === null) return null;
  return (
    node.childForFieldName('argument') ?? // C/C++ subscript_expression
    node.childForFieldName('object') ?? // JS/TS subscript_expression
    node.childForFieldName('value') ?? // Python subscript
    node.childForFieldName('operand') ?? // Go index_expression
    node.childForFieldName('array') // Java array_access
  );
}

const BINDING_FIELDS = ['name', 'declarator', 'pattern', 'left'] as const;
/** Step of a stack entry that searches the node itself. */
const SEARCH = -1;

function bindingIdentifier(
  root: SyntaxNode,
  options: CallableFlowCaptureOptions,
): SyntaxNode | undefined {
  // Explicit stack: syntax depth is input-controlled. An entry searches a node
  // (step SEARCH), tries its binding field `step`, or, past the fields, expands
  // its named children. Each is read only after the previous one failed, in the
  // order of the recursive search. A field child is usually also a named child; `seen`
  // skips a subtree that already failed instead of searching it twice.
  const stack: { node: SyntaxNode; step: number }[] = [{ node: root, step: SEARCH }];
  const seen = new Set<number>();
  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const { node, step } = entry;
    if (step === SEARCH) {
      if (options.identifierNodeTypes.has(node.type)) return node;
      const id = node.id;
      if (seen.has(id)) continue;
      seen.add(id);
      const base = subscriptBase(node);
      stack.push(base === null ? { node, step: 0 } : { node: base, step: SEARCH });
    } else if (step < BINDING_FIELDS.length) {
      stack.push({ node, step: step + 1 });
      const field = node.childForFieldName(BINDING_FIELDS[step]);
      if (field !== null && field.id !== node.id) stack.push({ node: field, step: SEARCH });
    } else {
      const children = node.namedChildren;
      for (let i = children.length - 1; i >= 0; i--)
        stack.push({ node: children[i], step: SEARCH });
    }
  }
  return undefined;
}

/** Operation count for the depth-linearity test (test hook). */
let operandNodeVisits = 0;
let operatorScanLength = 0;
let qualifiedAnchorVisits = 0;
let countOperandNodeVisits = false;

/** Nodes visited and total length of the spans searched for unary operators. */
export function getCallableFlowCaptureStats(): {
  operandNodeVisits: number;
  operatorScanLength: number;
  qualifiedAnchorVisits: number;
} {
  return { operandNodeVisits, operatorScanLength, qualifiedAnchorVisits };
}

/** Clear counters; tests opt in with `true` and disable again in `finally`. */
export function resetCallableFlowCaptureStats(enabled = false): void {
  operandNodeVisits = 0;
  operatorScanLength = 0;
  qualifiedAnchorVisits = 0;
  countOperandNodeVisits = enabled;
}

/**
 * With `memo` (node id → identifier, null for none), each node's answer is
 * computed once per file: it depends on the node's subtree alone.
 */
function terminalIdentifier(
  node: SyntaxNode,
  options: CallableFlowCaptureOptions,
  memo?: Map<number, SyntaxNode | null>,
): SyntaxNode | undefined {
  const stack: Array<{ node: SyntaxNode; children?: Generator<SyntaxNode> }> = [{ node }];
  while (stack.length > 0) {
    const frame = stack[stack.length - 1]!;
    if (frame.children === undefined) {
      const known = memo?.get(frame.node.id);
      if (known === null) {
        stack.pop();
        continue;
      }
      if (known === undefined && countOperandNodeVisits) operandNodeVisits++;
      const found =
        known ?? (options.identifierNodeTypes.has(frame.node.type) ? frame.node : undefined);
      if (found !== undefined) {
        // Every waiting ancestor accepts the first identifier its child finds.
        for (const ancestor of stack) memo?.set(ancestor.node.id, found);
        return found;
      }
      frame.children = terminalIdentifierCandidates(frame.node);
    }
    const next = frame.children.next();
    if (!next.done) stack.push({ node: next.value });
    else {
      memo?.set(frame.node.id, null);
      stack.pop();
    }
  }
  return undefined;
}

/** Preserve field precedence and reverse child order without recursive calls. */
function* terminalIdentifierCandidates(node: SyntaxNode): Generator<SyntaxNode> {
  const base = subscriptBase(node);
  if (base !== null) {
    yield base;
    return;
  }
  for (const fieldName of ['name', 'property', 'field', 'method', 'declarator']) {
    const field = node.childForFieldName(fieldName);
    if (field !== null && field.id !== node.id) yield field;
  }
  for (let i = node.namedChildCount - 1; i >= 0; i--) {
    const child = node.namedChild(i);
    if (child !== null) yield child;
  }
}

/**
 * True when more than one identifier leaf sits under `node`. With `memo`
 * (node id -> leaves, capped at 2) a subtree is counted once per file: the
 * count depends on the subtree alone. Visits the last child first and stops
 * at the second leaf, like the plain walk it replaces.
 */
function hasMultipleIdentifierLeaves(
  node: SyntaxNode,
  options: CallableFlowCaptureOptions,
  memo?: Map<number, number>,
): boolean {
  const stack: Array<{ node: SyntaxNode; pending?: (SyntaxNode | null)[]; leaves: number }> = [
    { node, leaves: 0 },
  ];
  let seen = 0;
  for (;;) {
    const frame = stack[stack.length - 1]!;
    if (frame.pending === undefined) {
      const known = memo?.get(frame.node.id);
      if (known === undefined && countOperandNodeVisits) operandNodeVisits++;
      if (known !== undefined) frame.leaves = known;
      else if (options.identifierNodeTypes.has(frame.node.type)) frame.leaves = 1;
      else frame.pending = [...frame.node.namedChildren];
      seen += frame.leaves;
      if (seen > 1) {
        // Stop at the second leaf, as the plain walk did. A frame whose counted
        // part (its finished children plus the open frames above it) already
        // holds two leaves holds more than one; the others are unfinished.
        let counted = 0;
        for (let i = stack.length - 1; i >= 0; i--) {
          counted += stack[i]!.leaves;
          if (counted > 1) memo?.set(stack[i]!.node.id, 2);
        }
        return true;
      }
    }
    const child = frame.pending?.pop();
    if (child !== undefined) {
      if (child !== null) stack.push({ node: child, leaves: 0 });
      continue;
    }
    // This subtree is counted. Its leaves count for every node above it.
    memo?.set(frame.node.id, Math.min(frame.leaves, 2));
    stack.pop();
    const parent = stack[stack.length - 1];
    if (parent === undefined) return frame.leaves > 1;
    parent.leaves += frame.leaves;
  }
}

function findFirstDescendantOfTypes(
  root: SyntaxNode,
  types: ReadonlySet<string>,
): SyntaxNode | null {
  const stack: SyntaxNode[] = [...root.namedChildren].filter(
    (child): child is SyntaxNode => child !== null,
  );
  while (stack.length > 0) {
    const node = stack.shift()!;
    if (types.has(node.type)) return node;
    for (const child of node.namedChildren) if (child !== null) stack.push(child);
  }
  return null;
}

function binaryFact(
  kind: 'copy' | 'alias' | 'address' | 'store' | 'load',
  anchor: SyntaxNode,
  leftRole: 'destination' | 'pointer',
  left: OperandSyntax,
  rightRole: 'source' | 'pointer',
  right: OperandSyntax,
): CaptureMatch {
  return {
    [`@callable-flow.${kind}`]: nodeToCapture(`@callable-flow.${kind}`, anchor),
    [`@callable-flow.${leftRole}`]: operandCapture(`@callable-flow.${leftRole}`, left),
    ...operandMetadataCaptures(leftRole, left),
    ...(left.indirection > 0
      ? {
          [`@callable-flow.${leftRole}-indirection`]: syntheticCapture(
            `@callable-flow.${leftRole}-indirection`,
            left.node,
            String(left.indirection),
          ),
        }
      : {}),
    [`@callable-flow.${rightRole}`]: operandCapture(`@callable-flow.${rightRole}`, right),
    ...operandMetadataCaptures(rightRole, right),
    ...(right.indirection > 0
      ? {
          [`@callable-flow.${rightRole}-indirection`]: syntheticCapture(
            `@callable-flow.${rightRole}-indirection`,
            right.node,
            String(right.indirection),
          ),
        }
      : {}),
  };
}

function operandCapture(name: string, operand: OperandSyntax) {
  return syntheticCapture(name, operand.node, operand.name);
}

function operandMetadataCaptures(
  role: 'source' | 'destination' | 'pointer' | 'binding' | 'callee' | 'receiver',
  operand: OperandSyntax,
): Record<string, ReturnType<typeof nodeToCapture>> {
  return {
    [`@callable-flow.${role}-kind`]: syntheticCapture(
      `@callable-flow.${role}-kind`,
      operand.node,
      operand.expressionKind,
    ),
    ...(operand.qualifiedName !== undefined
      ? {
          [`@callable-flow.${role}-qualified-name`]: syntheticCapture(
            `@callable-flow.${role}-qualified-name`,
            operand.node,
            operand.qualifiedName,
          ),
        }
      : {}),
  };
}

function addSignatureCaptures(
  match: Record<string, ReturnType<typeof nodeToCapture>>,
  anchor: SyntaxNode,
  signature: CallableCaptureSignature | undefined,
): void {
  if (signature?.parameterCount !== undefined) {
    match['@callable-flow.expected-arity'] = syntheticCapture(
      '@callable-flow.expected-arity',
      anchor,
      String(signature.parameterCount),
    );
  }
  if (signature?.parameterTypes !== undefined) {
    match['@callable-flow.expected-types'] = syntheticCapture(
      '@callable-flow.expected-types',
      anchor,
      JSON.stringify(signature.parameterTypes),
    );
  }
  if (signature?.parameterTypeClasses !== undefined) {
    match['@callable-flow.expected-type-classes'] = syntheticCapture(
      '@callable-flow.expected-type-classes',
      anchor,
      JSON.stringify(signature.parameterTypeClasses),
    );
  }
  if (signature?.isConst !== undefined) {
    match['@callable-flow.expected-const'] = syntheticCapture(
      '@callable-flow.expected-const',
      anchor,
      String(signature.isConst),
    );
  }
}

function firstCapture(match: CaptureMatch) {
  return Object.values(match)[0];
}

function compareCaptures(
  a: ReturnType<typeof nodeToCapture> | undefined,
  b: ReturnType<typeof nodeToCapture> | undefined,
): number {
  if (a === undefined) return b === undefined ? 0 : 1;
  if (b === undefined) return -1;
  return (
    a.range.startLine - b.range.startLine ||
    a.range.startCol - b.range.startCol ||
    a.name.localeCompare(b.name)
  );
}
