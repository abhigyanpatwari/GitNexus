/**
 * `ReferenceSite` — a pre-resolution usage fact collected by `ScopeExtractor`
 * (RFC §3.2 Phase 1; Ring 2 PKG #919).
 *
 * One record per `@reference.*` capture. The extractor records:
 *   - the name being referenced (method/field/class name),
 *   - the source range,
 *   - the innermost lexical scope containing the reference,
 *   - the reference kind (call, read, write, inherits, etc.),
 *   - optional call-form classification from `provider.classifyCallForm`,
 *   - optional explicit-receiver hint for dotted calls (`user.save()`),
 *   - optional arity for call sites.
 *
 * Reference sites are consumed by the resolution phase (RFC §3.2 Phase 4)
 * which routes each through `Registry.lookup` / `resolveTypeRef` and
 * emits the final `Reference` record into `ReferenceIndex`.
 *
 * **Pre-resolution only.** `ReferenceSite` intentionally carries no
 * `toDef`, `confidence`, or `evidence`. Those are populated by the
 * resolution step that reads this record and produces a `Reference`
 * (defined in `./types.ts`).
 */

import type { ParameterTypeClass } from './symbol-definition.js';
import type { Callsite, DefId, Range, ScopeId, SourcePosition } from './types.js';

/**
 * What kind of usage this reference represents — the graph-edge kind
 * emitted after resolution (`CALLS`, `READS`, `WRITES`, etc.).
 *
 * Matches the `kind` field on `Reference` in `./types.ts` so the
 * resolution phase can pass it through without re-classification.
 */
export type ReferenceKind =
  | 'call'
  | 'read'
  | 'write'
  | 'type-reference'
  | 'inherits'
  | 'import-use'
  // An identifier in object-literal property-value position
  // (`{ emitScopeCaptures: emitCppScopeCaptures }`, shorthand `{ hook }`).
  // Resolution is owned entirely by the post-finalize property-dispatch pass
  // (`emitPropertyDispatchCalls` via the callable-gated finalized-bindings
  // walker `findCallableBindingInScope`; `resolveReferenceSites` skips these
  // sites), so a non-function value never produces a reference. Emitted as a `USES`
  // reference edge — NOT `CALLS` (a registration is not an invocation;
  // Kythe `ref` / Joern `METHOD_REF` precedent). The invocation side is
  // recovered separately by the property-dispatch pass, which uses
  // `propertyKey` to synthesize CALLS at member-call sites (#2437).
  | 'value-ref'
  // A macro invocation (`log!(...)` / `vec![...]`). Resolved against
  // `Macro`-labeled definitions ONLY (see `MacroRegistry`) so a macro
  // never aliases a same-named free function — macros and functions are
  // disjoint namespaces. Emitted as a `USES` edge, not `CALLS`.
  | 'macro';

/**
 * How a call site binds its target. Informs `Registry.lookup` Step 2
 * (type-binding path):
 *   - `'free'`   — bare call (no receiver); resolution via lexical chain.
 *   - `'member'` — dotted call (`x.foo()`); resolution via receiver type.
 *   - `'constructor'` — `new Foo()`; receiver is the class itself.
 *   - `'index'`  — index expression (`arr[0]`); rare as a dispatch site.
 *
 * Only meaningful for `kind === 'call'`; ignored for reads/writes.
 */
export type CallForm = 'free' | 'member' | 'constructor' | 'index';

/** Mirrors the source element positions. Null denotes an element with no known constant. */
type ElementConstants = readonly (string | null | ElementConstants)[];

export interface ReferenceSite {
  /** Exact identifier capture; atRange still describes the whole expression. */
  readonly nameRange?: Range;
  /** Graph caller for a synthesized invocation whose callable is looked up elsewhere.
   *  Never changes lexical resolution from `inScope` (for example FastAPI Depends). */
  readonly callerScope?: ScopeId;
  /** Lexical lookup anchor when it differs from the reference's structural owner. */
  readonly lookupScope?: ScopeId;
  readonly lookupPurpose?: import('./types.js').LookupPurpose;
  /** The inheritance clause distinguishes extension from implementation at this site. */
  readonly heritageKind?: 'EXTENDS' | 'IMPLEMENTS';
  /** The name being referenced (e.g., `'save'`, `'User'`, `'count'`). */
  readonly name: string;
  /**
   * Optional raw, qualified form of the referenced name when the source wrote
   * a qualified path (e.g. a C++ base `struct D : Other::Inner` yields
   * `'Other::Inner'`). `name` keeps the simple tail (`'Inner'`) for the existing
   * scope-chain contract; resolution normalizes this via `normalizeQualifiedName`
   * and resolves it against the full-path `QualifiedNameIndex` BEFORE the
   * simple-tail walk, so a same-tail nested base resolves to the correct
   * sibling instead of the first-inserted one (issue #1982). Populated only by
   * per-language captures that emit `@reference.qualified-name`; absent
   * otherwise, in which case resolution is unchanged.
   */
  readonly rawQualifiedName?: string;
  /** The provider could not bind this base to a source declaration.
   * Preserve its range and mark the hierarchy incomplete. */
  readonly unresolvedInheritanceBase?: true;
  /**
   * Top-level generic/template arguments the source wrote ON this reference —
   * `class UserValidator : IValidator<string>` yields `['string']` on the
   * `inherits` site whose `name` is `IValidator`.
   *
   * `name` is the BASE name and stays that way: every lookup in resolution is
   * keyed by it, and one declaration answers for every instantiation of itself.
   * This records what the erasure threw away, so a consumer that needs the
   * INSTANTIATION — receiver-bound interface dispatch, which must not fan a
   * `IValidator<string>` receiver out to an `IValidator<int>` implementor
   * (#2912) — can ask for it without re-parsing the source.
   *
   * Derived generically from the anchor capture's own text (see
   * `collectReferenceSites`), so no language query change is needed: an emitter
   * whose `@reference.inherits` anchor spans the whole base gets this for free,
   * and one whose anchor is the bare name simply leaves it absent.
   *
   * An explicit empty list confirms a bare base and allows its declared
   * defaults to apply. An absent list can represent a bare base or missing
   * capture data. Consumers then retain the target without specializing it.
   */
  readonly typeArguments?: readonly string[];
  /** Source-text range of this reference. */
  readonly atRange: Range;
  /**
   * Innermost lexical scope that contains `atRange`. Resolved by the
   * extractor via position lookup and frozen here so the resolution
   * phase doesn't re-compute it per call.
   */
  readonly inScope: ScopeId;
  readonly kind: ReferenceKind;
  /** Set when `kind === 'call'`. */
  readonly callForm?: CallForm;
  /** A constructor delegates to its own type or initializes its declared base. */
  readonly constructorInitializer?: 'self' | 'base';
  /**
   * Explicit receiver for dotted calls (`user.save()` → `{ name: 'user' }`).
   * Passed through to `Registry.lookup.explicitReceiver`.
   */
  readonly explicitReceiver?: {
    readonly name: string;
    /** Exact type of a receiver expression. Null means its value type could not be established. */
    readonly typeId?: DefId | null;
    /** False for temporary values that cannot supply an address to a member call. */
    readonly addressable?: false;
  };
  /** Argument count at the call site; used by `provider.arityCompatibility`. */
  readonly arity?: number;
  /** Explicit argument labels in source order. */
  readonly namedArguments?: readonly string[];
  /** Zero-based source positions of the labels in a mixed positional/named argument list. */
  readonly namedArgumentPositions?: readonly number[];
  /** A lambda outside the parentheses binds the final parameter. */
  readonly hasTrailingLambda?: true;
  /** The sole argument is a scalar literal, proving it cannot be a function value. */
  readonly singleScalarLiteral?: true;
  /** Placement of array spreads in the call's direct argument list. */
  readonly spreadArguments?: NonNullable<Callsite['spreadArguments']>;
  /**
   * Object-literal key under which a `value-ref` site registers its value
   * (`{ emitScopeCaptures: emitHook }` → `'emitScopeCaptures'`; shorthand
   * `{ emitHook }` → `'emitHook'`). Consumed by the property-dispatch pass
   * to connect member-call sites (`x.emitScopeCaptures()`) to registered
   * functions (#2437). Only set for `kind === 'value-ref'`.
   */
  readonly propertyKey?: string;
  /** RHS of the immediately preceding member assignment for a direct JS/TS call. */
  readonly precedingMemberWrite?: Range;
  /**
   * Object a `value-ref` site is assigned onto, when the source names it
   * (`api.getUser = getUser` → `{ name: 'api' }`). Property dispatch then
   * connects `x.getUser()` only when `x` binds the same declaration, instead
   * of every function registered under `getUser`. Absent for object literals.
   */
  readonly propertyOwner?: {
    /** An empty name represents a computed owner that cannot be bound. */
    readonly name: string;
    /** A standalone assignment directly in a module or function body. */
    readonly straightLine?: 'standalone' | 'consecutive';
    /** A loop can revisit an earlier source position in this scope. */
    readonly loop?: Range;
    /** The assigned expression names no function. Its site has an empty name and no nameRange. */
    readonly unknownValue?: true;
  };
  /**
   * Inferred argument types at the call site, one per argument. An
   * empty-string entry means "unknown" — consumers narrowing overload
   * candidates treat unknown as any-match. Populated by languages
   * that can derive types from literals / constructor expressions
   * (C#: `42` → `'int'`, `"alice"` → `'string'`).
   */
  readonly argumentTypes?: readonly string[];
  /** Source facts aligned with argumentTypes when a call names an argument, uses
   * an explicit passing mode, or supplies a known integral constant. */
  readonly argumentDetails?: readonly {
    readonly name?: string;
    readonly mode?: string;
    /** The source expression is invalid in its evaluation context. */
    readonly invalidReason?: string;
    /** Values of distinct expression arms that must each convert to a candidate parameter. */
    readonly constantBranches?: readonly [string, string];
    /** The operand borrows storage whose lifetime ends in the caller. */
    readonly stackAllocated?: true;
    /** Signed base-ten integer, kept as text across the parse cache. */
    readonly constantValue?: string;
    /** Integral constants of an aggregate expression, including nested elements. */
    readonly elementConstants?: ElementConstants;
    /** A contextual type name that must denote a builtin for the captured conversion to hold. */
    readonly requiredBuiltin?: string;
    /** Ordered conversions whose validity depends on declarations at the call site. */
    readonly conversion?: {
      readonly source: string;
      /** Value of an integral constant before the first conversion. */
      readonly sourceInteger?: string;
      /** The first integral conversion explicitly allows wrapping on overflow. */
      readonly sourceUnchecked?: true;
      /** The original operand reads storage at runtime. */
      readonly sourceVariable?: true;
      /** Source construction that must bind before its value has this type. */
      readonly sourceCall?: SourcePosition;
      readonly steps: readonly { readonly target: string; readonly conditional?: true }[];
    };
    /** A simple source operand whose declaration needs workspace lookup. */
    readonly lookup?: {
      readonly name: string;
      readonly kind: 'value' | 'call' | 'sequence';
      /** Static operand type for a source-dependent invocation or projection. */
      readonly inputType?: string;
      readonly qualifier?: string;
      /** The expression's built-in type when no ordinary declaration shadows it. */
      readonly fallbackType?: string;
    };
  }[];
  /**
   * Optional per-argument type-shape sidecar for languages that need
   * cv/ref/pointer distinctions during constraint filtering. This is
   * intentionally separate from `argumentTypes`, which stays normalized
   * for existing overload narrowing and conversion-rank logic.
   */
  readonly argumentTypeClasses?: readonly ParameterTypeClass[];
  /**
   * Compact encoding of a receiver that is itself an expression, so resolution
   * can type it by folding over structure instead of re-parsing the receiver's
   * source text.
   *
   * Format and the reason it is a string rather than `MixedChainStep[]` live in
   * `receiver-chain-codec.ts` — briefly, the store's interning reviver re-shares
   * objects only when they carry `nodeId` + `filePath`, which a chain step does
   * not, so an object encoding would survive every warm load as fresh
   * allocations.
   *
   * Absent whenever the receiver is a bare name, which is the overwhelming
   * majority of sites — the field costs nothing where it is not needed.
   */
  readonly receiverChain?: string;
  /** Zero-based index among the subscript steps of a receiver, in source
   * order. Present only on the temporary call site used for index lookup. */
  readonly indexOrdinal?: number;
  /**
   * This site sits in CALLEE position: it is the expression being invoked by an
   * enclosing call, not a value the program otherwise consumes. Only ever set on
   * `kind: 'read'` sites, and only by languages whose member-read capture also
   * matches the callee of a member call (`obj.f()` yields both a `call` site on
   * `f` and a `read` site on `obj.f`).
   *
   * It is a POSITION FACT, not a decision. Whether that read is redundant
   * depends on what the tail resolves to, which the capture layer cannot know:
   *
   *   - tail is a METHOD  → the read duplicates the call's own edge and must be
   *                         suppressed (an `ACCESSES → m` beside a `CALLS → m`
   *                         at the same position is a phantom).
   *   - tail is a FIELD   → the read is GENUINE. `h.dep.Work()` where
   *                         `Work func() error` selects a func-typed field and
   *                         then calls the value it holds; deleting the read
   *                         erases the only evidence that the field was used
   *                         (callback/hook structs, hand-rolled mocks).
   *
   * The suppression is therefore applied at edge emission, where the resolved
   * target's kind is known — see `tryEmitEdge`. Absent on every site that is not
   * in callee position, so nothing changes for languages that never set it.
   */
  readonly inCalleePosition?: boolean;
  /**
   * This `inherits` site describes an embedded field written as a POINTER
   * (`struct S { *T }`) rather than as a value (`struct S { T }`).
   *
   * Go's method-set rules make the two forms genuinely different, so the
   * distinction cannot be normalized away without producing wrong answers
   * (go.dev/ref/spec#Struct_types):
   *
   *   - `S` embeds `T`  → `MS(S)` and `MS(*S)` get promoted methods with
   *                       receiver `T`; only `MS(*S)` also gets those with
   *                       receiver `*T`.
   *   - `S` embeds `*T` → `MS(S)` AND `MS(*S)` get promoted methods with
   *                       receiver `T` **or** `*T`.
   *
   * So with `func (t *T) Ping()`, `S{T}` does not implement a `Ping` interface
   * by value while `S{*T}` does. Collapsing the forms makes both answers the
   * same, and one of them is then wrong.
   *
   * A POSITION FACT, like `inCalleePosition`: the capture layer records how the
   * field was spelled and resolution decides what it means. Set only by
   * languages with pointer-embedding semantics (Go today); absent everywhere
   * else, so every other language's sites stay byte-identical.
   */
  readonly embeddedAsPointer?: boolean;
  /**
   * The call sits inside a branch that is provably unreachable from the
   * indexed source at compile time — a Zig `if (CONST_FALSE)` body, or the
   * `else` of `if (CONST_TRUE)`,
   * where the condition folds to a comptime-known boolean. Set only when
   * `kind === 'call'` and only by languages that compute static gating (Zig
   * today); absent everywhere else, so every other site stays byte-identical.
   * Threaded to `Reference.staticGated` and then `GraphRelationship.staticGated`.
   */
  readonly staticGated?: boolean;
}

/**
 * One step in a mixed receiver chain — the decoded form of a receiver that is
 * itself an expression rather than a bare name.
 *
 * For `svc.getUser().address.save()`, the receiver of `save` decodes to
 * `[{ kind: 'call', name: 'getUser' }, { kind: 'field', name: 'address' }]`
 * over a base receiver of `svc`.
 *
 * Lives here rather than beside its producer because it is part of the
 * ScopeExtractor output contract that this package owns: the producer
 * (`extractMixedChain`) walks a tree-sitter AST and so must stay in the
 * analyzer, but the shape it yields crosses into resolution.
 */
/** A provider's literal classification or a lexical name to look up at the
 * subscript. The cache uses a digest for names a chain segment cannot represent. */
export type IndexOperand =
  | { readonly kind: 'literal' | 'binding' | 'binding-digest'; readonly value: string }
  | { readonly kind: 'rejected' };

/** One hop in a receiver chain. An index with no operand evidence preserves
 * the provider's ordinary element lookup. */
export type MixedChainStep =
  | { kind: 'field' | 'call'; name: string }
  | { kind: 'await'; name?: undefined }
  | { kind: 'index'; name?: undefined; operand?: IndexOperand };
