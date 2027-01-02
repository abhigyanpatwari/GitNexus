/**
 * Scope-resolution → legacy graph-node ID bridging.
 *
 * Two functions:
 *   - `resolveDefGraphId` — turn a scope-resolution `SymbolDefinition`
 *     into the graph's node id for the corresponding legacy node.
 *   - `resolveCallerGraphId` — walk a scope chain from a reference
 *     site upward to find the enclosing function/method/class and
 *     return its graph-node id. Falls back to the File node for
 *     module-level calls so those still get an edge source.
 *
 * Next-consumer contract: language-agnostic. Any OO language with
 * file-level module semantics (TypeScript, Java, Go, Kotlin) can
 * reuse `resolveCallerGraphId` as-is. Languages with different
 * top-level semantics (COBOL programs, Rust crate modules) may want
 * a different file-level fallback — cross that bridge when they
 * migrate.
 */

import type {
  NodeLabel,
  ParameterTypeClass,
  ScopeId,
  ScopeLookupPolicy,
  SourcePosition,
  SymbolDefinition,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { generateId } from '../../../../lib/utils.js';
import {
  AMBIGUOUS_POSITION,
  exactPositionKey,
  localNameKey,
  positionKey,
  qualifiedKey,
  simpleKey,
  type GraphNodeLookup,
} from '../graph-bridge/node-lookup.js';
import {
  isOverloadableCallable,
  isPositionQualifiedLocalLabel,
} from '../../utils/callable-labels.js';
import { templateConstraintsIdTag } from '../../utils/template-arguments.js';
import { parameterShapeIdTag } from '../../utils/method-props.js';
import { definitionIdPosition, type DefinitionNamespaces } from '../utils/definition-id.js';
import { cachedCallerChildren, cachedCallerLookupStart } from '../scope/name-lookup-cache.js';

const isResolveDefGraphIdMemoEnabled = (): boolean => {
  const raw = process.env.GITNEXUS_RESOLVE_DEF_GRAPH_ID_MEMO;
  if (raw === undefined || raw.trim() === '') return true;
  const value = raw.trim().toLowerCase();
  return value !== '0' && value !== 'false' && value !== 'off' && value !== 'no';
};

interface GraphDefinition extends DefinitionNamespaces {
  /** Scope-resolution def id — carries the declaration position (#2699). */
  nodeId?: string;
  /** Graph position when the provider parses an embedded source buffer. */
  graphPosition?: SourcePosition;
  qualifiedName?: string;
  literalMemberName?: string;
  type?: NodeLabel;
  parameterTypes?: readonly string[];
  parameterTypeClasses?: readonly ParameterTypeClass[];
  parameterCount?: number;
  templateArguments?: readonly string[];
  templateConstraints?: unknown;
}

const defGraphIdMemoKey = (filePath: string, def: GraphDefinition) =>
  [
    filePath,
    def.nodeId,
    def.graphPosition?.startLine,
    def.graphPosition?.startCol,
    def.type,
    def.qualifiedName,
    def.literalMemberName,
    def.parameterCount,
    def.parameterTypes?.length ? def.parameterTypes.join(',') : undefined,
    parameterShapeIdTag(def.parameterTypes, def.parameterTypeClasses, true),
    def.graphNamespacePrefix ?? def.namespacePrefix,
    def.templateArguments?.length ? def.templateArguments.join(',') : undefined,
    def.templateConstraints === undefined
      ? undefined
      : templateConstraintsIdTag(def.templateConstraints),
  ] as const;

// A lookup revisits the same definitions. Keep one snapshot per definition so
// in-place changes invalidate the result without rebuilding a long string key.
interface DefinitionMemo {
  key: ReturnType<typeof defGraphIdMemoKey>;
  value: string | undefined;
}

/** Null when the memo was off at the lookup's first use. Reading the environment is slow. */
const defGraphIdMemoByLookup = new WeakMap<
  GraphNodeLookup,
  WeakMap<GraphDefinition, DefinitionMemo> | null
>();

/**
 * Labels that may legitimately ANCHOR a CALLS/ACCESSES edge as the
 * source ("caller"). A Variable / Property can be the TARGET of an
 * edge (e.g., a write-access to `user.name`), but it cannot be a
 * caller — variables don't execute code, so attributing a call to a
 * sibling Variable in the same scope produces nonsense edges like
 * `Variable:create → Function:create` (which the simpleKey fallback
 * in `resolveDefGraphId` then silently rewrites to
 * `Function:create → Function:create`, a self-loop that doesn't exist
 * in the source).
 *
 * Module-level call expressions inside a `const X = expr(args)`
 * declaration are the canonical case where this used to fail: the
 * walk-up over module scope's ownedDefs (only Variables) would land
 * on the FIRST Variable, get name-aliased to its sibling Function
 * with the same simple name, and emit a self-CALLS. With this label
 * restricted to function/class-likes, those calls correctly fall
 * through to the File-node fallback at the bottom of the walk.
 */
export const CALLER_ANCHOR_LABELS: ReadonlySet<NodeLabel> = new Set<NodeLabel>([
  'Function',
  'Method',
  'Constructor',
  'Module',
  'Class',
  'Protocol',
  'Category',
  'Interface',
  'Struct',
  'Enum',
  // Record is class-like executable context for declaration initializers.
  // Without this anchor, calls from Java static-field / C# property initializers
  // fall through to File even though the canonical Record node is linkable.
  'Record',
]);

function isCallerAnchorLabel(label: NodeLabel): boolean {
  return CALLER_ANCHOR_LABELS.has(label);
}

function rangeContainsPoint(
  range: { startLine: number; startCol: number; endLine: number; endCol: number },
  at: { startLine: number; startCol: number },
): boolean {
  if (at.startLine < range.startLine || at.startLine > range.endLine) return false;
  if (at.startLine === range.startLine && at.startCol < range.startCol) return false;
  if (at.startLine === range.endLine && at.startCol > range.endCol) return false;
  return true;
}

/**
 * Adapter over the canonical {@link isOverloadableCallable} — deliberately NOT a
 * second spelling of the label set. An earlier revision of this file inlined
 * `Function | Method | Constructor` here, which recreated the exact twin-list
 * drift this PR adds a guard test for elsewhere.
 */
const isCallableDef = (d: SymbolDefinition): boolean => isOverloadableCallable(d.type);

/**
 * True when `range` is the body of `def` itself — the scope's start position
 * equals the def's declaration position.
 *
 * Safe to compare directly: `scope-extractor.ts` builds a def id as
 * `def:<filePath>#<startLine>:<startCol>:<type>:<name>` from the same `Range`
 * a scope carries, so both sides share one coordinate base and need no
 * conversion. (Do not "fix" this against the 1-based reading in
 * `defStartLine`'s docblock — what matters here is that the two sides agree
 * with each other, not which base they use.)
 */
function scopeIsCallableBody(
  range: { startLine: number; startCol: number },
  def: SymbolDefinition,
): boolean {
  const position = definitionIdPosition(def.nodeId, def.filePath);
  if (position === undefined) return false;
  return position.line === range.startLine && position.column === range.startCol;
}

/** Pick the callable that owns `atRange` when multiple overloads share a class scope. */
function pickCallerCallableDef(
  scope: {
    readonly id: ScopeId;
    readonly kind: string;
    readonly lookupPolicy?: ScopeLookupPolicy;
    readonly range: { startLine: number; startCol: number; endLine: number; endCol: number };
    readonly ownedDefs: readonly SymbolDefinition[];
  },
  scopes: ScopeResolutionIndexes,
  atRange?: { startLine: number; startCol: number },
): { def: SymbolDefinition; fromChildScope: boolean } | undefined {
  // A provider can place default arguments and similar expressions in the
  // scope that evaluates them, outside their physical declaration container.
  if (atRange !== undefined && scope.lookupPolicy?.callerScopeIsAuthoritative !== true) {
    for (const childId of cachedCallerChildren(scope.id, scopes)) {
      const child = scopes.scopeTree.getScope(childId);
      if (child === undefined) continue;
      if (!rangeContainsPoint(child.range, atRange)) continue;
      const childCallable = child.ownedDefs.find(isCallableDef);
      if (childCallable === undefined) continue;
      if (child.kind === 'Function') return { def: childCallable, fromChildScope: true };
      // A Block-kind scope is a callable boundary ONLY when the scope IS that
      // callable's own body. Kotlin `lambda_literal` and Ruby `do_block`/`block`
      // are @scope.block deliberately (#1757 smart casts), so the kind gate
      // alone would never let a closure there become a call SOURCE (#2699).
      //
      // But relaxing the gate to accept ANY Block owning a callable is wrong:
      // a nested `fun foo()` declared inside a block is owned by that block, so
      // a call made at BLOCK level — outside foo — would be misattributed to
      // foo. The alignment test discriminates them. For a closure the
      // declaration and the scope sit on the SAME node (the anchor discipline
      // documented in javascript/query.ts), so their start positions match; for
      // a nested function the block starts at `{` and the def starts at the
      // declaration, so they do not.
      if (child.kind === 'Block' && scopeIsCallableBody(child.range, childCallable)) {
        return { def: childCallable, fromChildScope: true };
      }
    }
  }
  // Owning a declaration is not the same as being its executable body: a
  // block may own a function prototype or a nested declaration while the
  // current statement still belongs to the surrounding callable.
  const own = scope.ownedDefs.find(
    (def) =>
      isCallableDef(def) &&
      (scope.kind === 'Function' ||
        (scope.kind === 'Block' && scopeIsCallableBody(scope.range, def))),
  );
  return own === undefined ? undefined : { def: own, fromChildScope: false };
}

/**
 * Look up a `SymbolDefinition` in the graph node lookup.
 *
 * Tries the type-prefixed fully-qualified key FIRST. That's the only
 * correct key when:
 *   - Two classes in the same file define a method with the same
 *     simple name (`class User: def save` + `class Document: def save`).
 *   - A top-level function and a class method share a simple name
 *     (`def save` + `class User: def save` — the Function's qualifier
 *     is just `save`, which would alias the Method's simple-key slot
 *     without the type prefix).
 *
 * Falls back to the simple name for definitions whose qualifier the
 * lookup didn't capture (rare, but keeps cross-file simple-name
 * resolution working for languages that don't yet synthesize
 * qualifiers).
 */
/**
 * Trailing segment of a dotted qualified name (`Outer.inner` -> `inner`),
 * with any function-local `@line:col` identity suffix stripped
 * (`run.pick@5:10` -> `pick`).
 *
 * The graph node's `name` property is the bare source name, so the position
 * key must compare against that — the position it carries is already the
 * disambiguator, and leaving the suffix on would make every local miss.
 */
function simpleNameOf(qualifiedName: string): string {
  const dot = qualifiedName.lastIndexOf('.');
  const tail = dot === -1 ? qualifiedName : qualifiedName.slice(dot + 1);
  return tail.replace(LOCAL_IDENTITY_SUFFIX, '');
}

/**
 * The function-local identity marker appended by `localIdentity` (`name@row:col`).
 * Shared so the stripper above and the fail-closed guard in
 * `resolveCallerGraphId` cannot disagree about what counts as a local.
 */
const LOCAL_IDENTITY_SUFFIX = /@\d+:\d+$/;

/**
 * The OTHER callable label the same construct may be registered under.
 *
 * A def and its graph node describe one construct, but they do not always agree
 * on its LABEL: some structure phases emit a type's methods as `Function` nodes
 * while the scope extractor derives `Method` from the `@declaration.method`
 * anchor. Every key `resolveDefGraphId` builds is label-scoped, so such a pair
 * misses ALL of them and lands on the label-agnostic, first-write-wins
 * `simpleKey` at the bottom (#2807 follow-up, measured in Swift).
 *
 * ONE definition, consulted by all three key families — position, local-name
 * guard, qualified — because they are not independent: leaving it out of the
 * position key makes the fail-closed guard beside it UNREACHABLE for exactly the
 * split the qualified retry serves, so the retry inherits a case the guard was
 * written to stop (a function-local aliased onto a same-named class method).
 * What each family may do with it differs and is documented at each site.
 */
function siblingCallableLabel(label: NodeLabel): NodeLabel | undefined {
  if (label === 'Method') return 'Function';
  if (label === 'Function') return 'Method';
  return undefined;
}

export function resolveDefGraphId(
  filePath: string,
  def: GraphDefinition,
  nodeLookup: GraphNodeLookup,
): string | undefined {
  const qn = def.qualifiedName;
  if (qn === undefined || qn.length === 0) return undefined;
  let bucket = defGraphIdMemoByLookup.get(nodeLookup);
  if (bucket === undefined) {
    bucket = isResolveDefGraphIdMemoEnabled() ? new WeakMap() : null;
    defGraphIdMemoByLookup.set(nodeLookup, bucket);
  }
  if (bucket === null) return resolveDefGraphIdUncached(filePath, def, nodeLookup);
  const key = defGraphIdMemoKey(filePath, def);
  const cached = bucket.get(def);
  if (cached?.key.every((part, i) => part === key[i])) return cached.value;
  const resolved = resolveDefGraphIdUncached(filePath, def, nodeLookup);
  bucket.set(def, { key, value: resolved });
  return resolved;
}

/** A field may have a variable scope definition and a property graph node. */
function memberPropertyAtPosition(
  nodeLookup: GraphNodeLookup,
  filePath: string,
  def: GraphDefinition,
  qualifiedName: string,
  row: number,
  name: string,
): string | undefined {
  if (def.type !== 'Variable' || !qualifiedName.includes('.')) return undefined;
  const atLine = nodeLookup.get(positionKey(filePath, 'Property', row, name));
  if (!atLine) return undefined;
  const namespace = def.graphNamespacePrefix ?? def.namespacePrefix;
  const scoped = namespace
    ? nodeLookup.get(qualifiedKey(filePath, 'Property', `${namespace}.${qualifiedName}`))
    : undefined;
  const field = scoped ?? nodeLookup.get(qualifiedKey(filePath, 'Property', qualifiedName));
  return field === atLine ? field : undefined;
}

function resolveDefGraphIdUncached(
  filePath: string,
  def: GraphDefinition,
  nodeLookup: GraphNodeLookup,
): string | undefined {
  const qn = def.qualifiedName;
  if (qn === undefined || qn.length === 0) return undefined;
  if (def.type !== undefined) {
    // ONE binding for all three key families — see `siblingCallableLabel`, which
    // documents why they cannot be given independent answers. What each family
    // is allowed to DO with it still differs, and is documented at each site.
    const siblingLabel = siblingCallableLabel(def.type);
    // Position key FIRST (#2699). A def and its graph node are the same
    // construct, so they share a source line — the only evidence that
    // separates a function-local declaration from a same-named file-level one
    // without either side having to model the scope chain. Node ids are
    // 0-based, def ids 1-based. An `AMBIGUOUS_POSITION` tombstone (two
    // callables on one line) falls through to the name-based keys below.
    //
    // For a closure binding the two query channels still anchor on different
    // AST nodes (outer wrapper vs inner callable), but the graph node's
    // `startLine` follows the initializer (#2735) so this join matches even
    // when the binding is split across lines.
    const definitionPosition =
      def.graphPosition !== undefined
        ? { line: def.graphPosition.startLine, column: def.graphPosition.startCol }
        : definitionIdPosition(def.nodeId, filePath);
    const line = definitionPosition?.line;
    if (line !== undefined && isPositionQualifiedLocalLabel(def.type)) {
      const simple = def.literalMemberName ?? simpleNameOf(qn);
      if (definitionPosition !== undefined) {
        const exactHit = nodeLookup.get(
          exactPositionKey(
            filePath,
            def.type,
            definitionPosition.line - 1,
            definitionPosition.column,
          ),
        );
        if (exactHit !== undefined && exactHit !== AMBIGUOUS_POSITION) return exactHit;
        if (exactHit === undefined && siblingLabel !== undefined) {
          const siblingExactHit = nodeLookup.get(
            exactPositionKey(
              filePath,
              siblingLabel,
              definitionPosition.line - 1,
              definitionPosition.column,
            ),
          );
          if (siblingExactHit !== undefined && siblingExactHit !== AMBIGUOUS_POSITION) {
            return siblingExactHit;
          }
        }
      }
      const posHit =
        nodeLookup.get(positionKey(filePath, def.type, line - 1, simple)) ??
        memberPropertyAtPosition(nodeLookup, filePath, def, qn, line - 1, simple);
      if (posHit !== undefined && posHit !== AMBIGUOUS_POSITION) return posHit;
      // Retry under the sibling callable label when the def's OWN label
      // registered NOTHING here — see `siblingCallableLabel`. Both keys in this
      // block are label-scoped, so under a split the position join misses and
      // the guard below cannot fire, and the def falls through to the qualified
      // retry that ends on the class method of the same name: a function-local
      // `func helper` inside `Host.run` was aliased onto `Host.helper`, taking
      // its calls with it, even at a different arity.
      //
      // Deliberately NOT dot-gated the way the qualified retry is: this key is
      // not a name. `(file, line, simple name)` identifies one declaration by
      // itself — that is why `positionKey` needs no qualifier at all — so
      // crossing the two callable labels here cannot alias a top-level `save`
      // onto a class's `save` the way a bare NAME would.
      //
      // Gated on `posHit === undefined` so an `AMBIGUOUS_POSITION` tombstone
      // keeps meaning ambiguous: two callables already claim this line under the
      // def's own label, and relabelling must not resolve by picking a third.
      if (posHit === undefined && siblingLabel !== undefined) {
        const siblingPosHit = nodeLookup.get(positionKey(filePath, siblingLabel, line - 1, simple));
        if (siblingPosHit !== undefined && siblingPosHit !== AMBIGUOUS_POSITION) {
          return siblingPosHit;
        }
      }
      // FAIL CLOSED when a function-local of this name exists in the file (#2699
      // follow-up). Falling through to the name keys would end at the label-agnostic,
      // first-write-wins `simpleKey` below and alias this def onto whichever same-named
      // callable was registered first — reproducibly minting a FALSE edge. A missing
      // edge is the correct failure direction for a graph whose consumers include
      // `impact`; a fabricated caller is not. Gated on `localNameKey` so this ONLY
      // fires where the collision is real — a file with no such local keeps its
      // previous fallback behaviour for legitimate differences in query anchors.
      // Embedded source offsets are explicit graphPosition facts joined above.
      //
      // Multi-line closure bindings are NOT this case anymore (#2735): their graph
      // `startLine` follows the initializer, so the position key above hits.
      if (nodeLookup.get(localNameKey(filePath, def.type, simple)) !== undefined) {
        return undefined;
      }
      // Same guard under the sibling label: a local the structure phase
      // registered as `Function` must still stop a `Method`-labelled def of that
      // name from reaching `simpleKey`, or the split re-opens the fabricated
      // edge this guard exists to close. Unlike the position retry above this
      // arm is NOT conditioned on the own-label lookup missing — it only ever
      // returns `undefined`, and a missing edge is the correct failure
      // direction; declining to check would be the risky choice, not this.
      if (
        siblingLabel !== undefined &&
        nodeLookup.get(localNameKey(filePath, siblingLabel, simple)) !== undefined
      ) {
        return undefined;
      }
    }
    // Name forms to try for every keyed lookup below, most specific first.
    //
    // #1982/#2742: some scope-extractors qualify a def by its enclosing CLASS
    // chain (`A.Inner`) or leave it a bare tail, while the structure-phase node is
    // keyed by the full path (`NS.A.Inner`, or a Rust `mod` chain). The
    // namespace-prefixed form is therefore the more specific one and must be tried
    // first — the bare form happily matches a same-named item at a DIFFERENT
    // namespace depth in the same file and returns it before any retry is reached
    // (#2742: a call into `mod inner { fn dispatch }` bound to the crate-root
    // `fn dispatch` and rendered as a self-loop).
    //
    // Applied to the TAGGED keys too, not just the plain one. Previously only the
    // plain key had the prefixed retry, so for a namespace/mod-qualified def every
    // tagged key — constraints, parameter types, parameter shape, arity, template
    // arguments — composed from the bare tail and simply missed the node
    // `node-lookup.ts` had registered under the qualified name. Those keys exist to
    // separate overloads, so leaving them dead meant a mod-scoped overload set
    // depended on whichever later key happened to catch it.
    const defType = def.type;
    const nsPrefix = def.graphNamespacePrefix ?? def.namespacePrefix;
    const nameForms =
      nsPrefix !== undefined && nsPrefix.length > 0 ? [`${nsPrefix}.${qn}`, qn] : [qn];
    // The label split described on `siblingCallableLabel` also kills every key
    // above: they are all label-scoped, so a split pair misses all of them and
    // lands on the label-agnostic simple key at the bottom of this function —
    // which is first-write-wins, so two same-named methods in ONE file both
    // resolved to whichever was registered first. That silently misattributed
    // every call in the second method's body to the first (#2807 follow-up;
    // measured in Swift, where `class A { func run }` + `class B { func run }`
    // gave A.run both bodies' edges and B.run none).
    //
    // Crossing the two callable labels is sound HERE only for a name that
    // carries its owner: `A.run` names exactly one construct whatever the
    // label, while a bare `run` is precisely the aliasing the label was added
    // to prevent (a top-level `save` vs a class's `save`). Hence the dot gate —
    // it keeps the original guarantee intact for unqualified names. The
    // position key above needs no such gate because it is not a name.
    const lookupTagged = (tag: string): string | undefined => {
      for (const form of nameForms) {
        const hit = nodeLookup.get(qualifiedKey(filePath, defType, `${form}${tag}`));
        if (hit !== undefined) return hit;
      }
      if (siblingLabel === undefined) return undefined;
      for (const form of nameForms) {
        if (!form.includes('.')) continue;
        const hit = nodeLookup.get(qualifiedKey(filePath, siblingLabel, `${form}${tag}`));
        if (hit !== undefined) return hit;
      }
      return undefined;
    };

    // SFINAE / `requires`-clause disambiguation (issue #1579) — try the
    // constraint-fingerprinted key FIRST. Two function-template overloads
    // with identical `parameterTypes` but mutually-exclusive SFINAE
    // constraints route to their distinct graph nodes via this key.
    // Must run before the parameter-types key because both overloads
    // share the latter.
    let sharesConstraints = false;
    if (
      (def.type === 'Function' || def.type === 'Method') &&
      def.templateConstraints !== undefined
    ) {
      const tag = templateConstraintsIdTag(def.templateConstraints);
      const cHit = lookupTagged(tag);
      sharesConstraints = cHit === AMBIGUOUS_POSITION;
      const hit = sharesConstraints
        ? lookupTagged(`${tag}#${def.parameterCount}`) ||
          lookupTagged(`${tag}~${def.parameterTypes?.join(',')}`)
        : cHit;
      if (hit) return hit;
    }
    if (isOverloadableCallable(def.type)) {
      const shapeTag = parameterShapeIdTag(def.parameterTypes, def.parameterTypeClasses, true);
      if (shapeTag !== '') {
        const shapeHit = lookupTagged(shapeTag);
        if (shapeHit !== undefined) return shapeHit || undefined;
      }
    }
    // The keys below name the first overload with these types, so they cannot
    // tell apart overloads that share their constraints.
    if (sharesConstraints) return undefined;
    // Overload disambiguation: when the def carries parameter types,
    // try the parameter-typed key first so same-name same-arity
    // overloads route to their distinct graph nodes. Constructors are
    // included so a C# `: this(int)` / `: base(int)` chain, a Java
    // `this(int)`/`super(int)` chain, or `new Foo(int)` resolves to the
    // matching ctor overload instead of first-wins collapsing onto
    // another `Foo` ctor (a self-loop) — #1928 F38 / #2046.
    if (
      isOverloadableCallable(def.type) &&
      def.parameterTypes !== undefined &&
      def.parameterTypes.length > 0
    ) {
      const pHit = lookupTagged(`~${def.parameterTypes.join(',')}`);
      if (pHit !== undefined) return pHit;
    }
    // Arity-disambiguating key (see node-lookup.ts): route a same-name overload
    // to the structure node with the matching parameter count. Critical for a
    // zero-arg overload (no parameterTypes) that would otherwise collapse onto a
    // sibling overload via the source-order-dependent qualified key.
    if (isOverloadableCallable(def.type) && def.parameterCount !== undefined) {
      const aHit = lookupTagged(`#${def.parameterCount}`);
      if (aHit !== undefined) return aHit;
    }
    if (
      (def.type === 'Class' ||
        def.type === 'Struct' ||
        def.type === 'Interface' ||
        def.type === 'Enum' ||
        def.type === 'Record') &&
      def.templateArguments !== undefined &&
      def.templateArguments.length > 0
    ) {
      const tHit = lookupTagged(`~${def.templateArguments.join(',')}`);
      if (tHit !== undefined) return tHit;
    }
    const qualifiedHit = lookupTagged('');
    if (qualifiedHit !== undefined) return qualifiedHit;
  }
  return resolveSimpleDefGraphId(nodeLookup, filePath, def, qn);
}

function resolveSimpleDefGraphId(
  nodeLookup: GraphNodeLookup,
  filePath: string,
  def: GraphDefinition,
  qn: string,
): string | undefined {
  const simpleName = def.literalMemberName ?? qn.slice(qn.lastIndexOf('.') + 1);
  // FAIL CLOSED before the label-agnostic simple key when a FUNCTION-LOCAL
  // callable of this name exists in the file. The guards above cover a def
  // that is itself a callable; a NON-callable def (`export const selected =
  // factory()`, a `Variable` with no graph node of its own) used to fall
  // through here and alias onto `wrapper.selected`, the function-local one
  // (#3182 review). Whatever the def's label, a bare name matching a local
  // callable is the aliasing this key cannot tell apart, and a missing edge
  // is the correct failure direction.
  for (const localLabel of LOCAL_CALLABLE_LABELS) {
    if (nodeLookup.get(localNameKey(filePath, localLabel, simpleName)) !== undefined) {
      return undefined;
    }
  }
  const fallback = nodeLookup.get(simpleKey(filePath, simpleName));
  // A property from another owner cannot identify an owner-qualified variable.
  return def.type === 'Variable' && qn.includes('.') && fallback?.startsWith('Property:')
    ? undefined
    : fallback;
}

/** Labels the structure phase registers function-local declarations under. */
const LOCAL_CALLABLE_LABELS: readonly NodeLabel[] = ['Function', 'Method'];

/** Return the unqualified name, preserving dots inside literal member keys. */
export function simpleQualifiedName(def: SymbolDefinition): string | undefined {
  if (def.literalMemberName !== undefined) return def.literalMemberName;
  const q = def.qualifiedName;
  if (q === undefined || q.length === 0) return undefined;
  const dot = q.lastIndexOf('.');
  return dot === -1 ? q : q.slice(dot + 1);
}

/**
 * Walk the scope chain from `startScope` upward looking for the first
 * scope whose `ownedDefs` contains a callable or class-like anchor — that's
 * our caller anchor. Translate via `nodeLookup` to the graph-node ID.
 *
 * Module-level references (e.g. Python `u = models.User()` at top
 * level) have no enclosing function/method/class. Fall back to the
 * File node for the scope's filePath so those calls still get an
 * edge source. Matches legacy DAG behavior where module-level CALLS
 * edges originate from the file symbol.
 */
export function resolveCallerGraphId(
  startScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  nodeLookup: GraphNodeLookup,
  atRange?: { startLine: number; startCol: number },
): string | undefined {
  let current: ScopeId | null = cachedCallerLookupStart(startScope, scopes);
  const visited = new Set<ScopeId>();
  let lastFilePath: string | undefined;
  while (current !== null) {
    if (visited.has(current)) return undefined;
    visited.add(current);
    const scope = scopes.scopeTree.getScope(current);
    if (scope === undefined) break;
    lastFilePath = scope.filePath;

    // Prefer Function/Method/Constructor anchors; fall back to
    // Class/Interface/Struct/Enum/Record. Variable/Property are NOT valid
    // caller anchors — see `isCallerAnchorLabel` for why.
    const picked = pickCallerCallableDef(scope, scopes, atRange);
    if (picked !== undefined) {
      const fnDef = picked.def;
      const id = resolveDefGraphId(fnDef.filePath, fnDef, nodeLookup);
      if (id !== undefined) return id;
      // FAIL CLOSED at a FUNCTION-LOCAL boundary (#2699 review P1-1).
      //
      // `fnDef` is the callable that genuinely owns this call site. When its
      // graph node cannot be named, climbing to the parent scope does not
      // degrade gracefully — it ATTRIBUTES THE CALL TO A FUNCTION THAT DOES NOT
      // MAKE IT. Measured before this guard, a closure whose literal starts on
      // the line after its binding
      //     $multi =
      //         function ($x) { return target($x); };
      // emitted `outer -> target` while the real `outer.$multi` node sat with no
      // outgoing edges: a CALLS edge present nowhere in the source, which is the
      // exact defect class #2699 exists to remove.
      //
      // Restricted to defs carrying the function-local `@line:col` identity,
      // because that is precisely the set whose position join can miss (the two
      // query channels anchor on different nodes by design). For every other
      // callable the historical climb is preserved, so this cannot silently
      // delete edges outside the local-identity path.
      // The scope we are standing in OWNS this call site and we have identified
      // its callable — we simply cannot name that callable's graph node. Climbing
      // to an ancestor here does not degrade gracefully: it credits the call to a
      // function that does not make it. Fail closed instead.
      return undefined;
    }
    const classDef = scope.ownedDefs.find((d) => isCallerAnchorLabel(d.type) && !isCallableDef(d));
    if (classDef !== undefined) {
      const id = resolveDefGraphId(scope.filePath, classDef, nodeLookup);
      if (id !== undefined) return id;
    }
    current = scope.parent;
  }
  // Module-level calls — fall back to the File node for the scope's filePath.
  if (lastFilePath !== undefined) {
    return generateId('File', lastFilePath);
  }
  return undefined;
}
