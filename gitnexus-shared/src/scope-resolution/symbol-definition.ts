/**
 * `SymbolDefinition` — the canonical shape of an indexed symbol record.
 *
 * Historically defined in `gitnexus/src/core/ingestion/model/symbol-table.ts`;
 * moved into `gitnexus-shared` as part of RFC #909 Ring 1 (#910) so the
 * scope-resolution types that reference it can live in the shared package
 * alongside their consumers (`gitnexus/` and `gitnexus-web/`).
 *
 * Providers add optional source and semantic metadata to this shared contract.
 */

import type { NodeLabel } from '../graph/types.js';
import type { Range, SourcePosition } from './types.js';

export interface ParameterTypeClass {
  /** Normalized base type, matching the coarse `parameterTypes` vocabulary when known. */
  base: string;
  /** Top-level cv signal preserved from the original C++ parameter spelling. */
  cv: 'none' | 'const' | 'volatile' | 'const volatile' | 'unknown';
  /** Coarse value/reference/pointer shape. */
  indirection: 'value' | 'lvalue-ref' | 'rvalue-ref' | 'pointer' | 'unknown';
  /** Number of pointer markers when indirection is `pointer`; otherwise 0. */
  pointerDepth: number;
  /** The provider established that this expression can initialize a null pointer. */
  nullPointerConstant?: true;
  /**
   * The provider could not establish whether this expression is a null pointer
   * constant, because the implementations of its language disagree. Converting it
   * to a pointer parameter is then unknown, and any other conversion is unaffected.
   */
  maybeNullPointerConstant?: true;
  /** More precise type identity when the normalized base combines distinct types. */
  typeIdentity?: string;
  /** Outer reference on a pointer with its depth and pointee shape preserved. */
  referenceKind?: 'lvalue-ref' | 'rvalue-ref';
  /** Qualifier on the outer pointer object, when relevant to binding that object. */
  pointerCv?: 'none' | 'const' | 'volatile' | 'const volatile';
  /** Original array type of an argument before conversion to a pointer. */
  sourceArrayType?: string;
  /** Kind of a compound indirect type requiring its own identity. */
  pointeeKind?: 'function' | 'array' | 'member';
  /** Normalized top-level template arguments, when a language preserves them. */
  templateArguments?: string[];
  /**
   * Per-level qualifiers of a multi-level pointer, innermost first: index 0 is
   * the pointed-to base type, the last entry is the level just below the
   * outermost pointer (the qualifier on the outermost pointer itself is not a
   * level). A reference to a qualified pointer can preserve a single level
   * to distinguish its pointee's qualifiers from the pointer's own qualifiers.
   */
  cvLevels?: readonly ('none' | 'const' | 'volatile' | 'const volatile')[];
  /**
   * Value category of an ARGUMENT expression, for languages that distinguish
   * them. `rvalue` covers temporaries and expiring values alike, so it does
   * not say that the object is a temporary. Set on argument classes only, and
   * only when the producer is certain; absent means unknown and readers must
   * not guess.
   */
  valueCategory?: 'lvalue' | 'rvalue';
  /**
   * Set on a PARAMETER class that is a reference to a deduced generic type
   * (an rvalue reference to a bare generic type parameter, or to an inferred
   * type): it binds either value category, so a language that restricts what an
   * rvalue reference may bind must not apply that restriction to it.
   */
  forwardingReference?: true;
  /** On a parameter, its single unconstrained generic type can be deduced from this slot.
   * On an argument, the unary call supplies a typed expression without explicit type arguments.
   * Both facts are needed to authorize deduction from this argument alone. */
  singleArgumentDeduction?: true;
  /** On the first argument of a call, the type argument list that the call
   * writes out. These arguments are fixed and not deduced from any argument. */
  explicitTypeArguments?: string;
}

/**
 * One declared generic/template TYPE PARAMETER — `T` in `class Box<T extends
 * Repo>`, `template <class T> struct Vec`, `interface Repo<T>`.
 *
 * NOT the same axis as `SymbolDefinition.templateArguments`, and conflating the
 * two is the defect this shape exists to end. `templateArguments` records the
 * arguments a declaration was written AGAINST (`template <> struct Vec<bool>` →
 * `['bool']`); `typeParameters` records the parameters it was written IN TERMS
 * OF. A declaration can carry both — a C++ partial specialization
 * `template <class T> struct Vec<T*>` has `templateArguments: ['T*']` AND
 * `typeParameters: [{name: 'T'}]` — and that pairing is precisely what tells a
 * partial specialization apart from the full specialization `template <> struct
 * Vec<T*>`, which carries the identical `templateArguments` and NO parameters.
 */
export interface TypeParameter {
  /** The parameter's declared name, exactly as written (`T`, `Ts`, `TKey`). */
  name: string;
  /**
   * The declared upper bound / constraint, verbatim and un-split, when the
   * declaration states one inline: `T extends Repo` → `Repo`, `T : Repo` →
   * `Repo`, `T extends Repo & Closeable` → `Repo & Closeable`.
   *
   * VERBATIM because the intersection/compound spellings differ per language
   * and a shared consumer that wants the first bound can take the first token
   * itself, while one that wants to round-trip the source cannot recover what a
   * split threw away. Absent when the parameter is unbounded, and absent when
   * the bound is declared OUT OF LINE (C# `where T : IRepo`, Kotlin/Rust
   * `where` clauses) — see `parseTypeParameterList`.
   */
  bound?: string;
  /** Source spelling of the default argument. A non-type parameter can supply a value expression. */
  defaultType?: string;
}

export interface SymbolDefinition {
  /** Exact identifier capture, when the provider supplied a source name. */
  readonly nameRange?: Range;
  /** An object or array literal evaluated afresh at this declaration. */
  readonly freshObject?: true;
  /** Canonical declaration when several declaration sites share one receiver binding. */
  readonly propertyOwnerOrigin?: Range;
  /** Innermost loop whose iterations allocate this fresh object. */
  readonly freshObjectLoop?: Range;
  /** Full declaration capture, retained to validate persisted graph ranges. */
  readonly declarationRange?: Range;
  nodeId: string;
  filePath: string;
  type: NodeLabel;
  /** Optional graph-source position (1-based line, 0-based column) for an
   *  embedded source buffer. Lexical scope identity remains in `nodeId`. */
  graphPosition?: SourcePosition;
  /** Canonical dot-separated qualified type name for class-like symbols
   *  (e.g. `App.Models.User`). Falls back to the simple symbol name when no
   *  package/namespace/module scope exists or no explicit qualified metadata is provided. */
  qualifiedName?: string;
  /** Evaluated literal member key when it contains a qualified-name separator. */
  literalMemberName?: string;
  /** A callable signature that participates in overload selection independently of its implementation. */
  isOverloadSignature?: boolean;
  parameterCount?: number;
  /** Number of required (non-optional, non-default) parameters.
   *  Enables range-based arity filtering: argCount >= requiredParameterCount && argCount <= parameterCount. */
  requiredParameterCount?: number;
  /** Required labels in a signature that also contains optional or variadic parameters. */
  requiredParameterNames?: readonly string[];
  /** Source position and spelling of a declared variadic parameter. */
  variadicParameter?: {
    readonly index: number;
    readonly name: string;
    /** A positional argument cannot bind any required parameter after the vararg. */
    readonly requiredAfter?: readonly string[];
    /** The final parameter that may receive a lambda outside the argument list. */
    readonly trailingLambdaName?: string;
  };
  /** Per-parameter type names for overload disambiguation (e.g. ['int', 'String']).
   *  Populated when parameter types are resolvable from AST (any typed language). */
  parameterTypes?: string[];
  /** Declared names in formal order for languages with named arguments. */
  parameterNames?: string[];
  /** Positional overload types, preserving annotations and any provider-inferred implicit types. */
  declaredParameterTypes?: string[];
  /** Additive per-parameter type shape sidecar for languages that need cv/ref/pointer distinctions.
   *  Does not participate in graph node identity unless a resolver explicitly opts in. */
  parameterTypeClasses?: ParameterTypeClass[];
  /** Raw return type text extracted from AST (e.g. 'User', 'Promise<User>') */
  returnType?: string;
  /**
   * Evidence from a method body. A receiver result follows the invoked instance.
   * A fresh instance of the declaring type has that fixed owner. Delegation
   * consults the overridden method. An unknown result stops an ancestor walk.
   */
  readonly untypedReturnKind?: 'self' | 'declaring-type' | 'super' | 'unknown';
  /** Declared type for non-callable symbols — fields/properties (e.g. 'Address', 'List<User>') */
  declaredType?: string;
  /** Known integral constant on a value declaration, as a signed base-ten integer. */
  constantValue?: string;
  /** Names of the members declared by a source enumeration. */
  enumMembers?: string[];
  /** Generic/template specialization arguments for class-like symbols (e.g. ['User'], ['T*']). */
  templateArguments?: string[];
  /**
   * Declared generic/template TYPE PARAMETERS, in DECLARATION ORDER — see
   * {@link TypeParameter} for how this differs from `templateArguments`.
   *
   * ORDER IS LOAD-BEARING: substitution is positional (`Repo<User>` binds the
   * FIRST parameter), so a set or a name-keyed map would discard exactly the
   * information this carries. Absent for a non-generic declaration and for every
   * language whose captures do not populate it, so a reader MUST treat absence
   * as "unknown", never as "not generic" — the two are indistinguishable here
   * and only the first is safe to act on.
   */
  typeParameters?: TypeParameter[];
  /** Per-language constraint payload for template / generic overloads
   *  (e.g. C++ `enable_if_t<P, T>` predicate trees, C++20 `requires` clauses).
   *  Opaque to shared code — the producing language adapter owns the shape
   *  and is the only consumer. Read via the optional
   *  `ScopeResolver.constraintCompatibility` hook during overload narrowing.
   *  Absent for symbols that have no constraints (the common case). */
  templateConstraints?: unknown;
  /** True when the producing language marked this callable as explicit.
   *  Currently used by C++ overload ranking to exclude explicit constructors
   *  from implicit user-defined conversion candidates. */
  isExplicit?: boolean;
  /** True when the callable is declared unavailable (for example C++ `= delete`).
   *  Unavailable callables still participate in overload selection, but a
   *  selected unavailable target must suppress edge emission. */
  isDeleted?: boolean;
  /** True when the declaration identity was synthesized rather than written in
   *  source (for example an anonymous class). Consumers may use this only as a
   *  conservative priority hint; it does not change graph-node identity. */
  isSynthetic?: boolean;
  /** The class is declared here without a body, as in `template <class T> class
   *  Box;`. Another declaration of it can have the body, and so the members. */
  isForwardDeclaration?: boolean;
  /** Provider-defined module boundary of the declaration, relative to its file unless absolute. */
  restrictedVisibility?: string;
  /** The declaration contributes a type binding without a value constructor. */
  typeNamespaceOnly?: boolean;
  /** Visibility limits on a constructor supplied by this declaration. */
  valueNamespaceRestrictions?: readonly string[];
  /** Parameter count for a positional constructor introduced by the declaration. */
  tupleConstructorArity?: number;
  /**
   * Whether the producing language saw EXPORT EVIDENCE on this declaration —
   * an `export` modifier, a later `export { name }` specifier, an `export
   * default name`. TRI-STATE, and the absence is load-bearing: `undefined`
   * means the language emitted no verdict (most languages, and any ECMAScript
   * file whose export surface is a CommonJS assignment the marker cannot read),
   * which readers MUST treat as "unknown" and fall back to their prior
   * behavior. Only `false` says "this module does not publish the name": a
   * `false` keeps a module-private `function foo` from being counted as a
   * wildcard provider or bound through a barrel's `export *` closure.
   */
  isExported?: boolean;
  /**
   * The producing language saw this declaration published as the module's
   * DEFAULT export (ECMAScript `export default function f`, `export default f`,
   * `export { f as default }`). Set only when true; absence means "not known to
   * be the default". The language's `moduleExports` surface reads it to publish
   * the declaration under its default-export key.
   */
  isDefaultExport?: boolean;
  /** Explicit names of an aliased or default binding. Empty for default-only bindings. */
  namedExports?: readonly string[];
  /** Canonical public names that bind this declaration only in type positions. */
  typeOnlyExports?: readonly string[];
  /** Links Method/Constructor/Property to owning Class/Struct/Trait nodeId */
  ownerId?: string;
  /** #1982/#1993: bridge-held enclosing-namespace path (e.g. `NS1`, `Outer.Inner`)
   *  tagged during the C++ resolution phase. Lets the graph bridge retry a
   *  namespace-prefixed node-lookup key and lets the qualified-base resolver
   *  break same-tail cross-namespace inheritance ties. A deliberate sidecar,
   *  separate from `qualifiedName`: it does NOT participate in graph node
   *  identity (node keys derive from filePath/type/qualifiedName) and leaves the
   *  qualifiedName-keyed resolution index untouched. Absent for the common case
   *  (non-namespace-nested defs and all non-C++ languages). */
  namespacePrefix?: string;
}
