/**
 * Resolve a compound-receiver expression's TYPE — `user.address.save()`,
 * `svc.get_user().save()`, `c.greet().save()` — to the class def of
 * the value the receiver expression produces.
 *
 * Three shapes (parsed C-family-style):
 *   - bare identifier `name` — look up via typeBinding chain
 *   - dotted `obj.field[.field]…` — walk fields via class-scope typeBindings
 *   - call `expr.method()` — recurse into expr, find method's return-type
 *     typeBinding on its class, resolve to a class
 *
 * **Field-fallback heuristic** (Phase-9C "unified fixpoint"): when the
 * receiver class has no `methodName`, walk its fields and try the
 * lookup on each field's type. Useful for dynamically-typed languages
 * (Python). Strictly-typed languages should pass
 * `fieldFallbackOnMethodLookup: false` via `ScopeResolver`.
 *
 * Generic for any C-family language (`.` member access, `()` call
 * syntax). Languages with non-C-family syntax (Ruby blocks, COBOL)
 * either don't trigger the call branch or skip this pass entirely.
 */

import { declaringTypeOf, type MethodResultLookup } from './inferred-method-results.js';
import { declaredNamespaceValue } from '../scope/published-namespace-member.js';
import type {
  IndexOperand,
  Range,
  ReferenceSite,
  Scope,
  ScopeId,
  SymbolDefinition,
  TypeRef,
} from 'gitnexus-shared';
import type {
  ElementAccessRoute,
  ReceiverMemberResolution,
  ScopeResolver,
} from '../contract/scope-resolver.js';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { WorkspaceResolutionIndex } from '../workspace-index.js';
import {
  erasedTypeApplication,
  matchingOpenParen,
  stripTemplateArguments,
  typeApplicationArguments,
} from '../../utils/template-arguments.js';
import { indexAccessRoute, IndexOperandCheck } from './index-access.js';
import {
  decodeReceiverChain,
  hasRejectedIndexOperand,
  type DecodedReceiverChain,
} from '../../utils/receiver-chain-codec.js';
import {
  namespaceCallReturnType,
  producerTypeRef,
  qualifiedCalleeReturnType,
} from './imported-return-types.js';
import type { ClassBindingLookup, DecorationStripper } from '../scope/walkers.js';
import {
  findClassBindingInScope,
  lookupNameClaim,
  hasExplicitNameClaim,
  resolveClassBindingForName,
  resolveQualifiedClassSpelling,
  findEnclosingClassDef,
  findExportedDef,
  namespaceImportAllowsMember,
  findExportedDefByName,
  findExportedDefIncludingImportedNames,
  findReceiverTypeBinding,
  isClassLike,
  isNamespaceNameShadowed,
  moduleScopeIdOf,
} from '../scope/walkers.js';

/** Max depth for compound-receiver chain resolution (`a().b().c().d()`).
 *  Practical code rarely exceeds 3-4 _syntactic_ hops, but languages
 *  with type-binding-mediated chains (Ruby's `x = obj.method()` binds
 *  `x → obj.method()` and recurses through the compound resolver) can
 *  triple the depth count because each intermediate step contributes
 *  two recursions (bare-ident → compound rawName → call-expr parse).
 *  8 covers 3-level chains with headroom while still capping
 *  pathological recursion. */
const COMPOUND_RECEIVER_MAX_DEPTH = 8;

const MAP_TUPLE_SENTINEL_RE = /^__(ASYNC_)?MAP_TUPLE_(\d+)__:(.+)$/;

/** Cast type the resolver can look up directly: a simple identifier. */
const SIMPLE_CAST_TYPE_RE = /^[a-zA-Z_]\w*$/;

/** A first paren group followed by `(`: under `castsAreTypeAssertions` the provider
 *  never parenthesizes a cast operand, so this is a call on a grouped callee,
 *  `(Factory)()`, or a cast of one, and not a cast to resolve. */
const GROUPED_CALL_RE = /^\([^()]*\)\s*\(/;

/** Classification-only shape for a cast type that is recognizable but
 *  NOT resolvable here: dotted qualifier (`com.example.Foo`), generic
 *  (`List<String>`), array (`Foo[]`), or combinations
 *  (`com.example.List<Foo>[]`) — shape `Ident(.Ident)*(<…>)?([])*`,
 *  whitespace-tolerant. No attempt is made to parse generic contents;
 *  `[^()]*` merely keeps expression-like paren content from matching.
 *  Matching this shape (when the simple-identifier shape doesn't)
 *  means the paren group IS a C-style cast whose target type we cannot
 *  look up — the only safe outcome is to resolve nothing, never to
 *  fall through to the pre-cast expression's own declared type. */
const UNPARSEABLE_CAST_TYPE_RE =
  /^[a-zA-Z_]\w*(?:\s*\.\s*[a-zA-Z_]\w*)*(?:\s*<[^()]*>)?(?:\s*\[\s*\])*$/;

export function parseMapTupleSentinel(
  text: string,
): { tupleIdx: number; rhs: string; asynchronous: boolean } | null {
  const match = MAP_TUPLE_SENTINEL_RE.exec(text);
  if (match === null) return null;
  const [, asyncPrefix, idxStr, rhs] = match;
  if (idxStr === undefined || rhs === undefined) return null;
  return { tupleIdx: Number(idxStr), rhs, asynchronous: asyncPrefix !== undefined };
}

/**
 * Notified with the spelling a receiver position was typed from and the class
 * it resolved to — see {@link noteReceiverType}. Pure side channel: this file
 * never reads it back, and resolution is identical whether or not it is set.
 */
type ReceiverTypeRecorder = (spelling: string, defId: string) => void;

interface ResolveCompoundReceiverOptions {
  /** Read method result evidence only in an expression known to invoke the method. */
  readonly inferBoundMethodResults?: MethodResultLookup;
  readonly receiverBindingIsInstance?: (binding: TypeRef) => boolean;
  readonly onNameFallback?: () => void;
  readonly lookupPosition?: TypeRef['lookupPosition'];
  /** Position of the subscript at its use. The receiver's type can be looked up
   * at a different declaration. */
  readonly indexOperandPosition?: TypeRef['lookupPosition'];
  readonly indexOperandCheck?: IndexOperandCheck;
  /** Inspect authored subscripts without using the resulting type for dispatch. */
  readonly validatingIndexOperands?: boolean;
  readonly namespaceTargetsAt?: (
    scope: ScopeId,
    position?: TypeRef['lookupPosition'],
  ) => ReadonlyMap<string, readonly string[]>;
  /**
   * Optional sink for the DECLARED TYPE SPELLINGS this fold typed receiver
   * positions from (#2912). The fold returns a class, and a class has lost the
   * generic arguments that decide which implementations an interface-typed
   * receiver can dispatch to; the caller keeps the last report whose def id
   * matches the returned class and reads the arguments off that spelling.
   */
  readonly recordReceiverType?: ReceiverTypeRecorder;
  /** Receives the type of the whole expression when that type names no class
   *  here. Only `elementTypeOf` can describe the members of such a type. */
  readonly recordUnresolvedType?: (type: TypeRef) => void;
  /** Owners of declaration-anchored types under this provider's lookup hooks.
   *  A receiver pass may share this map while its scope bindings are immutable. */
  readonly declaredReceiverOwners?: WeakMap<TypeRef, SymbolDefinition | null>;
  /** When true (default), if method lookup fails on the receiver's
   *  class, walk its fields and try the lookup on each field's class.
   *  Phase-9C "unified fixpoint" — Python-shaped heuristic. */
  readonly fieldFallback?: boolean;
  /** Container -> element, by subscript (`repos[0]`) or accessor (`data.Values`
   *  on a `Dictionary<K,V>` yields V). Returns the element type's simple name,
   *  or `undefined`. See the `ScopeResolver` field of the same name for why the
   *  two routes share one hook, and for why `undefined` on the `index` route
   *  means "not a container" — a step that gets it DECLINES, so a language must
   *  answer that route to get index folding at all. */
  readonly elementTypeOf?: (containerType: string, via: ElementAccessRoute) => string | undefined;
  /** `ScopeResolver.indexedTypeName`: an index step first checks whether the
   *  program declares the type a container spelling names (#4461). */
  readonly indexedTypeName?: ScopeResolver['indexedTypeName'];
  /** `ScopeResolver.subscriptMemberName`: where a program-declared type's
   *  subscripts are recorded. */
  readonly subscriptMemberName?: string;
  readonly resolveIndexedMember?: (
    owner: SymbolDefinition,
    name: string,
    site: ReferenceSite,
  ) => ReceiverMemberResolution | undefined;
  readonly subscriptSite?: ReferenceSite;
  /** Whether this container or result type is visible under its written
   *  name. A declaration's own name can differ from an import alias. Without
   *  a visibility hook, only a scope binding counts. */
  readonly indexedTypeVisible?: (
    fromScope: ScopeId,
    candidate: SymbolDefinition,
    spelling: string,
  ) => boolean;
  /** Walk up from the class scope to ancestor (Module) scopes when
   *  looking up a method's return-type typeBinding. Only enable for
   *  languages that hoist return-type bindings to Module scope (C#);
   *  otherwise we risk picking up unrelated module-level bindings. */
  readonly hoistTypeBindingsToModule?: boolean;
  /** `ScopeResolver.hoistedTypeBindingsRequireOwner`: a binding found by that
   *  walk counts only when a member of the class being asked about declared
   *  it — see `resolveMemberAtOwner`. */
  readonly hoistedTypeBindingsRequireOwner?: boolean;
  readonly invokedMethodResult?: MethodResultLookup;
  readonly recordMethodResult?: (owner: SymbolDefinition) => void;
  readonly useMethodBody?: boolean;
  readonly isMethodReturnUnavailable?: (method: SymbolDefinition) => boolean;
  /** Authoritative method declarations from SemanticModel; no parallel symbol index. */
  readonly lookupOwnedMethods?: (
    ownerId: string,
    memberName: string,
  ) => readonly SymbolDefinition[];
  /** `ScopeResolver.resolveThisViaEnclosingClass` — the language declares that
   *  `this` IS the enclosing class rather than a per-function-scope binding.
   *  Read only by the `this` head seed below. */
  readonly resolveThisViaEnclosingClass?: boolean;
  /** Strip C-style cast expressions from the receiver text before
   *  resolving it (`stripCastWrappers`). Default `false` — the text
   *  reaches the resolver untouched and no cast logic runs. See the
   *  `ScopeResolver` contract toggle of the same name for the
   *  classifier grammar and per-language opt-in rules. */
  readonly stripReceiverCastExpressions?: boolean;
  /**
   * With `stripReceiverCastExpressions`: the cast is a static type assertion (TypeScript
   * `x as T`), which changes the type the checker sees and never the runtime object.
   * So the target is looked up in the type namespace (`import type` counts), a receiver
   * already known to be constructed as `A` stays `A`, and a target that names no class
   * resolves nothing rather than guessing from the operand's declared type. A field or
   * call-chain operand whose own class differs from the target also resolves nothing,
   * because how its value was built is not recorded. The
   * classifier handles recognized but unsupported outer targets separately.
   * Default `false`.
   */
  readonly castsAreTypeAssertions?: boolean;
  /** Surface syntax this language uses to construct a value, so an
   *  inline constructor receiver can be typed. Derived from the contract
   *  rather than re-declared, so a future sub-field cannot be added there
   *  and silently ignored here (#2708). */
  readonly constructionSyntax?: ScopeResolver['constructionSyntax'];
  /** `ScopeResolver.isTypeApplicationCall`: a call whose callee names a type
   *  constructor yields that TYPE, typed like a bare construction. */
  readonly isTypeApplicationCall?: ScopeResolver['isTypeApplicationCall'];
  /** Verified namespace handles visible in the current file. */
  readonly namespaceTargets?: ReadonlyMap<string, readonly string[]>;
  /** A namespace member may be a name the target module imported and
   *  publishes (hub modules). See `ScopeResolver.namespaceExportsIncludeImportedNames`. */
  readonly namespaceExportsIncludeImportedNames?: boolean;
  /** `ScopeResolver.isNamespaceMemberVisible`, bound to the provider. Absent ⇒
   *  every namespace member is visible, exactly as before. */
  readonly namespaceMemberVisible?: (def: SymbolDefinition) => boolean;
  readonly namespaceSkipsEnclosingClasses?: boolean;
  /** Resolve a qualified CLASS name (`opmod.Op`, `hub.sub.Thing`,
   *  `mod.Outer.Inner`) through the language's namespace chain walk
   *  (`ScopeResolver.resolveNamespaceChains`). Seeds the dotted-chain walk
   *  when its head is a namespace rather than a value: `opmod.Op.lookup` is
   *  the enum `Op` reached through the module `opmod`, then its variant
   *  `lookup` — a value of `Op` — and only then a method (PR #1432 review,
   *  8.10). Absent ⇒ the head must bind in scope, exactly as before. */
  readonly resolveQualifiedClass?: (
    qualifiedName: string,
    inScope: ScopeId,
    position?: TypeRef['lookupPosition'],
  ) => SymbolDefinition | undefined;
  /** Compact receiver chain for THIS site (`ReferenceSite.receiverChain`), when
   *  the language's capture emitter produced one. Present ⇒ the structural fold
   *  is tried before the text cascade; absent ⇒ behaviour is exactly as before.
   *  Consumed only at `depth === 0`: it describes the site's own receiver, so
   *  carrying it into a recursive call would re-fold it against an inner
   *  expression it does not describe. */
  readonly receiverChain?: string;
  /** Resolve a BARE identifier the way the dotted-chain head does: when a
   *  receiver typeBinding exists for the name, that binding decides the type and
   *  nothing else does. Off by default, so the text cascade keeps its existing
   *  (more permissive) behaviour; the structural fold turns it ON.
   *
   *  Without it, the bare-identifier branch falls through to a plain class-name
   *  lookup EVEN WHEN a binding existed but named no class — which types a local
   *  that merely SHADOWS a class as that class. That fabricated a `CALLS` edge
   *  (`const Config = make(1); Config.db.query()` emitted `entry → Database.query`),
   *  the exact wrong-edge failure this work exists to avoid. */
  readonly strictBaseBinding?: boolean;
  /** Per-language type-preserving decoration stripper, from the `ScopeResolver`
   *  contract. Passed to the class lookup at the base and step sites so a
   *  decorated declared type (`*Host`) resolves to its class. Absent for
   *  languages whose declared types carry no such decoration, and never applied
   *  by the shared lookup's other callers — see the contract's own note on why
   *  this is opt-in rather than global. */
  readonly stripTypePreservingDecoration?: DecorationStripper;
  /** `ScopeResolver.resolveQualifiedTypeSpellings`: a qualified declared or
   *  return type (`rp::C`) that binds nothing is resolved through the precise
   *  qualified route. Absent ⇒ both lookups are exactly as before. */
  readonly qualifiedTypeSpellings?: boolean;
  /** The definition a QUALIFIED callee (`rp::make`) names, through
   *  `ScopeResolver.splitQualifiedCallee` + `resolveQualifiedReceiverMember`
   *  — the same answer the qualified call itself got. Consulted for a
   *  free-call head whose name binds no callable; absent ⇒ such a head types
   *  nothing, exactly as before. */
  readonly resolveQualifiedCallee?: (
    callee: string,
    inScope: ScopeId,
    position?: TypeRef['lookupPosition'],
    argumentsText?: string,
  ) => SymbolDefinition | undefined;
  /** `ScopeResolver.qualifiedTypeLookupSpelling`, tried before `rawName` by
   *  declared and returned receiver types (member, head and fold lookups).
   *  Absent ⇒ `rawName` alone, exactly as before. */
  readonly qualifiedTypeLookupSpelling?: ScopeResolver['qualifiedTypeLookupSpelling'];
  readonly matchTemplateSpecializations?: ScopeResolver['matchTemplateSpecializations'];
}

/** The options the two declared-type lookups below read. */
type TypeLookupOptions = Pick<
  ResolveCompoundReceiverOptions,
  | 'recordReceiverType'
  | 'recordUnresolvedType'
  | 'onNameFallback'
  | 'qualifiedTypeSpellings'
  | 'qualifiedTypeLookupSpelling'
  | 'namespaceMemberVisible'
  | 'matchTemplateSpecializations'
>;

/** Is this hop the language's construction selector applied to the class
 *  itself — `Factory.new` — rather than an ordinary member named `new` on a
 *  value? Both call sites ask the identical question, so it is asked in one
 *  place (#2708). `onClassConstant` is what separates `Factory.new` from
 *  `factory.new`; see the contract field for the known limitation around a
 *  class-level override of the selector. */
function isConstructionSelectorHop(
  memberName: string,
  receiverClass: SymbolDefinition,
  onClassConstant: boolean,
  options: ResolveCompoundReceiverOptions,
): boolean {
  return (
    onClassConstant &&
    options.constructionSyntax?.selector === memberName &&
    isClassLike(receiverClass.type)
  );
}

/** The provider's literal keyword must be a whole token, even before a tab or newline. */
function startsWithConstructionKeyword(text: string, keyword: string): boolean {
  return text.startsWith(keyword) && /\s/.test(text.charAt(keyword.length));
}

/**
 * Type of a construction expression's callee — the class it constructs.
 *
 * `Service` (bare, when the language constructs without a keyword) and
 * `new Service` (keyword form) both name the class being built, so the
 * expression's type is that class. Together with
 * `isConstructionSelectorHop` (the `Class.new` spelling), this is where the
 * rule "constructing a class yields an instance of it" lives; the
 * per-language surface syntax arrives via `constructionSyntax` (#2708).
 * A type application (`Stack(u8)`, `isTypeApplicationCall`) names
 * its class the same way a bare construction does: the expression is the
 * TYPE rather than an instance, which receiver typing does not distinguish.
 *
 * Returns undefined when the language declares no construction syntax and
 * the call is no type application, when the callee names no class-like
 * symbol reachable from `inScope`, or when the keyword is required but
 * absent — never a guess.
 */
function resolveConstructionExpressionClass(
  fnExpr: string,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  options: ResolveCompoundReceiverOptions,
): SymbolDefinition | undefined {
  const syntax = options.constructionSyntax;
  const typeApplication = options.isTypeApplicationCall?.(fnExpr) === true;
  if (syntax === undefined && !typeApplication) return undefined;

  let calleeName: string | undefined;
  if (syntax?.keyword !== undefined && startsWithConstructionKeyword(fnExpr, syntax.keyword)) {
    calleeName = fnExpr.slice(syntax.keyword.length).trim();
  } else if (syntax?.bare === true || typeApplication) {
    calleeName = fnExpr;
  }
  // A `new`-keyword language reaching here without the keyword is an
  // ordinary free call, not a construction — resolving it to the class
  // would fabricate an edge (a factory function may share the class's
  // name).
  if (calleeName === undefined || calleeName.length === 0) return undefined;

  // Generic construction — `new Box<string>()` arrives here as `Box<string>`,
  // which names no class binding. Retry on the base name, the same
  // normalization `resolveClassBindingForName` (in `scope/walkers.ts`) already
  // applies for typed receivers (#2708).
  const baseName = stripTemplateArguments(calleeName).trim();
  const lastDot = baseName.lastIndexOf('.');
  if (lastDot !== -1) {
    const namespaceName = baseName.slice(0, lastDot);
    const exportedName = baseName.slice(lastDot + 1);
    const namespaceFiles = options.namespaceTargets?.get(namespaceName) ?? [];
    // A verified namespace is authoritative: do not fall through to the
    // workspace-wide simple-name heuristics on either a miss or ambiguity.
    if (namespaceFiles.length > 0) {
      if (
        isNamespaceNameShadowed(
          namespaceName,
          inScope,
          scopes,
          options.namespaceSkipsEnclosingClasses,
          options.lookupPosition,
        )
      )
        return undefined;
      const namespaceMatches = namespaceFiles
        .filter((targetFile) =>
          namespaceImportAllowsMember(
            inScope,
            namespaceName,
            exportedName,
            scopes,
            options.lookupPosition,
            targetFile,
          ),
        )
        .map((targetFile) =>
          options.namespaceExportsIncludeImportedNames === true
            ? findExportedDefIncludingImportedNames(
                targetFile,
                exportedName,
                index,
                scopes,
                options.namespaceMemberVisible,
              )
            : findExportedDef(targetFile, exportedName, index, options.namespaceMemberVisible),
        )
        .filter((def): def is SymbolDefinition => def !== undefined && isClassLike(def.type));
      return namespaceMatches.length === 1 ? namespaceMatches[0] : undefined;
    }
    const published = declaredNamespaceValue(
      namespaceName,
      exportedName,
      inScope,
      scopes,
      options.lookupPosition,
    );
    if (published !== undefined) {
      const def = published?.size === 1 ? published.values().next().value?.def : undefined;
      return def && isClassLike(def.type) ? def : undefined;
    }
  }

  const direct = findClassBindingInScope(inScope, calleeName, scopes, undefined, {
    onNameFallback: options.onNameFallback,
    position: options.lookupPosition,
    purpose: 'value',
    uniqueQualifiedNameFallback: typeApplication ? false : undefined,
  });
  if (direct !== undefined && isClassLike(direct.type)) return direct;

  if (baseName.length > 0 && baseName !== calleeName) {
    const viaBaseName = findClassBindingInScope(inScope, baseName, scopes, undefined, {
      onNameFallback: options.onNameFallback,
      position: options.lookupPosition,
      purpose: 'value',
      uniqueQualifiedNameFallback: typeApplication ? false : undefined,
    });
    if (viaBaseName !== undefined && isClassLike(viaBaseName.type)) return viaBaseName;
  }

  // Qualified callee — `new ns.Service()` / `new Outer.Inner()`. Prefer an
  // unambiguous qualified-name match, then fall back to the trailing simple
  // name the way receiver resolution does elsewhere (#2708).
  // Type-application syntax alone cannot justify a workspace-name guess.
  if (lastDot === -1 || typeApplication) return undefined;
  const root = baseName.slice(0, baseName.indexOf('.'));
  const claim = lookupNameClaim(inScope, root, scopes, {
    position: options.lookupPosition,
    purpose: 'value',
  });
  if (hasExplicitNameClaim(claim, root)) return undefined;

  const qualifiedIds = scopes.qualifiedNames.get(baseName);
  if (qualifiedIds.length === 1) {
    const qualified = scopes.defs.get(qualifiedIds[0]!);
    if (qualified !== undefined && isClassLike(qualified.type)) {
      options.onNameFallback?.();
      return qualified;
    }
  }
  const simpleName = baseName.slice(lastDot + 1);
  if (simpleName.length === 0) return undefined;
  const viaSimpleName = findClassBindingInScope(inScope, simpleName, scopes, undefined, {
    onNameFallback: options.onNameFallback,
    position: options.lookupPosition,
    purpose: 'value',
  });
  return viaSimpleName !== undefined && isClassLike(viaSimpleName.type) ? viaSimpleName : undefined;
}

/**
 * One position in a fold: the class the chain has reached, PLUS the declared
 * type text that produced it.
 *
 * The declared type is carried for two reasons, and the index step is its only
 * reader. First, it is the CONTAINER evidence that step demands: capture
 * normalizes `repos: User[]` down to `User`, so the resolved class alone cannot
 * tell a reduced container from a class the source merely subscripted, and
 * folding on that ambiguity typed `grid[0].run()` as `Grid.run`. Second, a
 * declared type that named NO class is still a usable position —
 * `Promise<User>` and `[]Repo` match nothing in the workspace — because a later
 * step may unwrap it; keeping only the class would strand those shapes at the
 * step that produced them.
 *
 * `undefined` when the position was reached by a route that has no declared type
 * to report (a static class receiver, say). A step needing one declines rather
 * than guessing.
 */
interface FoldState {
  /**
   * Absent when the position's declared type named no class — `Promise<User>`
   * and `[]Repo` name nothing in the workspace. ONE signal, not two: an earlier
   * version carried a separate `unresolvedDeclaredType` flag alongside a `def`
   * holding the PREVIOUS position, which no path ever read. Two sources of
   * truth for one fact, and the dead `def` read as intentional.
   *
   * Only an unwrapping step (await, index) can advance from an absent `def`;
   * every other step declines, because folding on against the previous class
   * would look the next member up on the wrong owner.
   */
  readonly def: SymbolDefinition | undefined;
  /**
   * The declared type AS WRITTEN — the spelling when capture normalized one
   * away (`TypeRef.declaredSpelling`), else `rawName` (they are the same string
   * when nothing was normalized). Only the index step reads it, and only the
   * as-written form separates `repos: User[]` from `grid: Grid`: both reduce to
   * a bare, resolvable class name.
   */
  readonly declaredType?: string;
  readonly declaredAtScope?: ScopeId;
  readonly lookupPosition?: TypeRef['lookupPosition'];
}

/**
 * The class a receiver position's DECLARED TYPE denotes — the one lookup every
 * route in this file uses to turn a `TypeRef` into an owner to look the next
 * member up on.
 *
 * ── WHY NOT `findClassBindingInScope(scope, typeRef.rawName)` ────────────────
 *
 * `rawName` is post-normalization, and several providers reduce a type
 * APPLICATION to its base name at capture time (`Mapped[User]` → `Mapped`,
 * `Repo<User>` → `Repo`). Handing that base name to the bare lookup takes its
 * workspace-wide qualified-name fallback, which consults no scope, no import
 * and no module: it binds whatever the workspace happens to declare under that
 * name. A third-party `Mapped[User]` beside an unrelated workspace
 * `class Mapped` then produces a confident WRONG edge — strictly worse than the
 * missing one it replaced, and not recoverable downstream.
 *
 * `resolveClassBindingForName` owns the grounding rule for exactly this
 * ({@link resolveErasedBaseName}: the scope chain binds the name, or the
 * declaration is in the same file, or the index proves the name is a template
 * family, or the file has no cross-file class channel to be absent from), but it
 * is entered on the SPELLING — a name that already lost its arguments is
 * indistinguishable from an ordinary class name. {@link erasedTypeApplication}
 * restores the application from `declaredSpelling`, which is what puts a
 * capture-time-erased receiver back on the grounded route.
 *
 * ── WHY IT IS ONE HELPER AND NOT FIVE CALL SITES ─────────────────────────────
 *
 * This file types a receiver position from a `TypeRef` in five places — the
 * structural fold's member step and its module-hoist branch, the cascade's
 * bare-identifier binding, the cascade's dotted-chain HEAD, and the cascade's
 * per-segment member walk. They are five routes to ONE question, and only three
 * were wired to the grounded lookup, which is what left the hole: a Python
 * `self.m.save(u)` whose fold step correctly refused fell THROUGH to the
 * cascade — a declined fold is documented as "no answer", never a veto — and
 * the cascade's own ungrounded member walk re-minted the very edge the grounds
 * had just rejected. One shared helper is what makes "the fold refused" and
 * "the cascade refused" the same sentence, rather than two lookups that happen
 * to agree until one of them is edited.
 *
 * `stripDecoration` stays a per-caller argument because it is a DIFFERENT
 * normalization with its own risk — its own docstring records that turning a
 * former `undefined` into a hit suppresses the `?? otherResolver(...)`
 * fallbacks two dozen call sites rely on. The three fold/binding callers pass
 * the provider's stripper as they always have; the two cascade callers pass
 * nothing, as they always have. So the only behaviour this helper changes
 * anywhere is the erasure grounding, and a `TypeRef` that was never reduced
 * resolves through the identical `findClassBindingInScope` call it did before
 * (`resolveClassBindingForName` tries that first, and a name with no `<`
 * returns immediately after it).
 *
 */
function classOfDeclaredType(
  typeRef: TypeRef,
  scopes: ScopeResolutionIndexes,
  options: ResolveCompoundReceiverOptions,
  stripDecoration?: DecorationStripper,
): SymbolDefinition | undefined {
  // `declaredAtScope`, never a scope the caller chose: all five sites passed
  // exactly this `TypeRef`'s own anchor, and taking it as a parameter is what
  // would let a sixth quietly not — which is the hole this helper exists to
  // close, one level up.
  // The report keeps the spelling it always had, whichever lookup answers: it
  // is read only for type ARGUMENTS (#2912), and the qualified spelling has none.
  const spelling = erasedTypeApplication(typeRef) ?? typeRef.rawName;
  // The cascade can omit the provider's stripper. Its answer may differ from
  // the folded lookup of the same declaration. Fallback observers also need
  // the actual lookup at each site to record whether its binding was grounded.
  const owners =
    stripDecoration === options.stripTypePreservingDecoration &&
    options.onNameFallback === undefined
      ? options.declaredReceiverOwners
      : undefined;
  const cached = owners?.get(typeRef);
  if (cached !== undefined) {
    return noteReceiverType(options.recordReceiverType, spelling, cached ?? undefined);
  }
  // An awaitable WRAPPER never names an owner. A spelling the language can
  // unwrap under `await` (`Future<User>`, carried whole by a provider that
  // keeps the wrapper so a member of the un-awaited value is not typed as a
  // member of the result) is container evidence about what the position
  // YIELDS, not a class the position IS. Erasing its arguments and binding the
  // head name would let a workspace class that happens to share the wrapper's
  // name — an SDK stub, a mock — capture every such receiver, and the
  // unique-name fallback would then hand `(await f).save()` the stub's `save`.
  // The position keeps its declared spelling, so an `await` step still
  // advances it; a member folded directly off it declines. A language that
  // strips the wrapper at capture time answers no await route and is unchanged.
  if (options.elementTypeOf?.(spelling, { kind: 'await' }) !== undefined) {
    owners?.set(typeRef, null);
    return undefined;
  }
  const lookup: ClassBindingLookup = {
    position: typeRef.lookupPosition,
    purpose: typeRef.lookupPurpose ?? 'type',
    onNameFallback: options.onNameFallback,
    qualifiedTypeSpellings: options.qualifiedTypeSpellings,
    matchTemplateSpecializations: options.matchTemplateSpecializations,
  };
  const qualified = classOfQualifiedTypeSpelling(
    typeRef,
    scopes,
    options.qualifiedTypeLookupSpelling,
    lookup,
    options.namespaceMemberVisible,
  );
  const def =
    qualified === undefined
      ? resolveClassBindingForName(
          typeRef.declaredAtScope,
          spelling,
          scopes,
          stripDecoration,
          lookup,
        )
      : (qualified ?? undefined);
  owners?.set(typeRef, def ?? null);
  return noteReceiverType(options.recordReceiverType, spelling, def);
}

/**
 * The class a declared type's QUALIFIED spelling names (`models.User`), or
 * `null` when that spelling cannot resolve. `undefined` means the provider
 * supplied no qualified spelling, so the caller may try the bare name.
 *
 * NAMESPACE-GROUNDED ONLY. The workspace-wide unique-name fallback is off for
 * this attempt, so a hit came from the qualifier's import (its target files,
 * filtered by `namespaceMemberVisible`), never from a name that happens to be
 * unique. A qualified miss is authoritative: the bare `rawName` cannot name
 * a different package's declaration just because it is unique in the repo.
 *
 * Use the scope selected by the provider for lexical imports. For a plain
 * spelling, start at the module so a parameter named after its file-level
 * import (`vault *vault.Vault`) does not hide the qualifier.
 *
 * Exported for the simple-typeBinding case in `receiver-bound-calls`, so a
 * receiver typed through a field and one typed through a parameter cannot
 * disagree on which package `models.User` means.
 */
export function classOfQualifiedTypeSpelling(
  typeRef: TypeRef,
  scopes: ScopeResolutionIndexes,
  qualifiedTypeLookupSpelling: ScopeResolver['qualifiedTypeLookupSpelling'],
  lookup: ClassBindingLookup,
  namespaceMemberVisible: ClassBindingLookup['namespaceMemberVisible'],
): SymbolDefinition | null | undefined {
  // Runs for every declared-type lookup in every language, so nothing is
  // allocated until the provider has actually returned a qualified spelling.
  const qualified = qualifiedTypeLookupSpelling?.(typeRef, scopes);
  if (qualified === null) return null;
  if (qualified === undefined || qualified === typeRef.rawName) return undefined;
  const spelling = typeof qualified === 'string' ? qualified : qualified.spelling;
  const importScope =
    typeof qualified === 'string'
      ? (moduleScopeIdOf(typeRef.declaredAtScope, scopes) ?? typeRef.declaredAtScope)
      : qualified.scope;
  return (
    resolveClassBindingForName(importScope, spelling, scopes, undefined, {
      ...lookup,
      namespaceMemberVisible,
      uniqueQualifiedNameFallback: false,
    }) ?? null
  );
}

/**
 * Report the SPELLING a receiver position was typed from, alongside the class
 * it resolved to (#2912).
 *
 * The fold answers "which class", which is all dispatch needed until generic
 * instantiation mattered: `IValidator<string>` and `IValidator<int>` fold to
 * the same declaration. The spelling is the only place the arguments survive,
 * and it exists at every one of these lookups already — reporting it costs a
 * function call and changes no resolution.
 *
 * Pairing it with the def id is what makes it usable: the caller keeps the LAST
 * report and uses it only if it names the class the fold ultimately returned,
 * so a route that typed an intermediate position, or a later route that
 * answered differently, cannot lend its arguments to another class.
 */
function noteReceiverType(
  record: ReceiverTypeRecorder | undefined,
  spelling: string,
  def: SymbolDefinition | undefined,
): SymbolDefinition | undefined {
  if (def !== undefined) record?.(spelling, def.nodeId);
  return def;
}

/**
 * The class a CALL's return type names, reported to the receiver-type side
 * channel — the return-type twin of {@link classOfDeclaredType}.
 *
 * The pairing it exists to keep in one place: the lookup goes through
 * `rawName`, while the SPELLING reported alongside it is the erased type
 * application, so an `IValidator<string>` return is reported with its
 * arguments intact. The spelling is built only once the lookup has actually
 * found a class, because it is discarded otherwise — and every fold hop
 * through a call reaches this, generic or not.
 *
 * A qualified return type (`rp::C make();`) binds nothing through the bare
 * lookup for the same reason a qualified declared type does not, so it takes
 * the same opt-in qualified route as a last resort (see
 * `ScopeResolver.resolveQualifiedTypeSpellings`).
 */
function classOfReturnType(
  retType: TypeRef,
  scopes: ScopeResolutionIndexes,
  options: TypeLookupOptions,
): SymbolDefinition | undefined {
  const lookup: ClassBindingLookup = {
    position: retType.lookupPosition,
    purpose: retType.lookupPurpose ?? 'type',
    onNameFallback: options.onNameFallback,
    qualifiedTypeSpellings: options.qualifiedTypeSpellings,
    matchTemplateSpecializations: options.matchTemplateSpecializations,
  };
  const qualified = classOfQualifiedTypeSpelling(
    retType,
    scopes,
    options.qualifiedTypeLookupSpelling,
    lookup,
    options.namespaceMemberVisible,
  );
  let def: SymbolDefinition | undefined;
  if (qualified !== undefined) {
    def = qualified ?? undefined;
  } else if (options.matchTemplateSpecializations !== undefined && retType.rawName.includes('<')) {
    def = resolveClassBindingForName(
      retType.declaredAtScope,
      retType.rawName,
      scopes,
      undefined,
      lookup,
    );
  } else {
    def = findClassBindingInScope(retType.declaredAtScope, retType.rawName, scopes, undefined, {
      position: retType.lookupPosition,
      purpose: retType.lookupPurpose ?? 'type',
      onNameFallback: options.onNameFallback,
    });
    if (def === undefined && options.qualifiedTypeSpellings === true) {
      def = resolveQualifiedClassSpelling(retType.declaredAtScope, retType.rawName, scopes, lookup);
    }
  }
  if (def === undefined) options.recordUnresolvedType?.(retType);
  const record = options.recordReceiverType;
  if (def === undefined || record === undefined) return def;
  return noteReceiverType(record, erasedTypeApplication(retType) ?? retType.rawName, def);
}

/** Does `inner` lie entirely inside `outer`? Positions compare line-first. */
function rangeWithin(inner: Range, outer: Range): boolean {
  return (
    (inner.startLine > outer.startLine ||
      (inner.startLine === outer.startLine && inner.startCol >= outer.startCol)) &&
    (inner.endLine < outer.endLine ||
      (inner.endLine === outer.endLine && inner.endCol <= outer.endCol))
  );
}

interface MemberCall {
  readonly invoked: boolean;
  readonly awaited?: boolean;
  readonly bound?: MethodResultLookup;
  /** A known invocation can still lack an implicitly bound instance. */
  readonly instanceBound?: boolean;
}

interface MemberLookup {
  readonly name: string;
  readonly scopes: ScopeResolutionIndexes;
  readonly index: WorkspaceResolutionIndex;
  readonly options: ResolveCompoundReceiverOptions;
  readonly call: MemberCall;
}

type MemberResult = TypeRef | SymbolDefinition | null | undefined;
type OwnerResult = MemberResult | 'self' | 'super' | 'declaring-type' | 'super-without-arguments';

function isMethodResultOwner(result: MemberResult): result is SymbolDefinition {
  return result != null && 'nodeId' in result;
}

function findHoistedBindingInAncestors(
  classScope: Scope,
  memberName: string,
  scopes: ScopeResolutionIndexes,
  declarations?: readonly SymbolDefinition[],
): TypeRef | undefined {
  let scope = classScope;
  while (scope.parent !== null) {
    const parent = scopes.scopeTree.getScope(scope.parent);
    if (!parent) return undefined;
    scope = parent;
    const binding = scope.typeBindings.get(memberName);
    if (!binding) continue;
    if (
      !declarations ||
      declarations.some(
        (def) =>
          def.declarationRange &&
          binding.bindingRange &&
          rangeWithin(def.declarationRange, binding.bindingRange),
      )
    )
      return binding;
  }
  return undefined;
}

function uniqueOwnedMethods(ownerId: string, lookup: MemberLookup): readonly SymbolDefinition[] {
  const members = lookup.options.lookupOwnedMethods?.(ownerId, lookup.name);
  if (!members) {
    const bindings = lookup.index.classScopeByDefId.get(ownerId)?.bindings.get(lookup.name);
    return bindings?.map((binding) => binding.def).filter((def) => def.type === 'Method') ?? [];
  }
  if (members.length < 2) return members;
  return [...new Map(members.map((def) => [def.nodeId, def])).values()];
}

function ambiguousInheritedSignature(
  ownerId: string,
  member: SymbolDefinition,
  lookup: MemberLookup,
): boolean {
  const methods = lookup.options.lookupOwnedMethods;
  if (!methods) return true;
  return lookup.scopes.methodDispatch
    .mroFor(ownerId)
    .some(
      (ancestor) =>
        ancestor !== ownerId &&
        methods(ancestor, lookup.name).some(
          (inherited) => member.parameterCount !== 0 || inherited.parameterCount !== 0,
        ),
    );
}

function declaredMemberResult(
  scope: Scope | undefined,
  methods: readonly SymbolDefinition[],
  lookup: MemberLookup,
): TypeRef | undefined {
  const direct = scope?.typeBindings.get(lookup.name);
  if (direct || !scope || !lookup.options.hoistTypeBindingsToModule) return direct;
  const [method] = methods;
  const exact = method && lookup.index.declaredReturnTypeByCallableId.get(method.nodeId);
  const captured = findHoistedBindingInAncestors(scope, lookup.name, lookup.scopes, methods);
  // Some providers normalize an awaited result in the lexical capture while
  // keeping its wrapper on the signature. Use that value only at an await,
  // with a single matching declaration and its original spelling as evidence.
  if (
    lookup.call.awaited &&
    methods.length === 1 &&
    captured?.source === 'return-annotation' &&
    exact !== undefined &&
    captured.declaredSpelling === exact.rawName
  )
    return captured;
  // Strict overload lookup otherwise uses the selected signature.
  return lookup.options.hoistedTypeBindingsRequireOwner ? (exact ?? captured) : (captured ?? exact);
}

function bodyResult(
  method: SymbolDefinition,
  options: ResolveCompoundReceiverOptions,
): OwnerResult {
  if (options.useMethodBody === false) return undefined;
  const kind = method.untypedReturnKind;
  return kind === 'unknown' ? null : kind;
}

function recordKnownReturnContract(
  method: SymbolDefinition,
  declared: TypeRef,
  lookup: MemberLookup,
): void {
  const record = lookup.options.recordMethodResult;
  if (!record || !lookup.call.invoked || !method.untypedReturnKind || !method.returnType) return;
  const owner = classOfDeclaredType(
    declared,
    lookup.scopes,
    { ...lookup.options, recordReceiverType: undefined, onNameFallback: undefined },
    lookup.options.stripTypePreservingDecoration,
  );
  if (owner) record(owner);
}

function agreesWithReturnEvidence(other: SymbolDefinition, method: SymbolDefinition): boolean {
  return (
    other.untypedReturnKind === method.untypedReturnKind &&
    (!method.untypedReturnKind || other.returnType === method.returnType)
  );
}

function hasConsistentInvocationResult(
  ownerId: string,
  lookup: MemberLookup,
  methods: readonly SymbolDefinition[],
  withoutArguments: boolean,
): boolean {
  const { options } = lookup;
  const [method] = methods;
  if (methods.some((def) => options.isMethodReturnUnavailable?.(def))) return false;
  if (withoutArguments && methods.some((def) => (def.requiredParameterCount ?? 1) > 0))
    return false;
  if (
    options.hoistedTypeBindingsRequireOwner &&
    (methods.length !== 1 || ambiguousInheritedSignature(ownerId, method, lookup))
  )
    return false;
  return methods.every((def) => agreesWithReturnEvidence(def, method));
}

/** A contract bound to this invocation is more specific than a hoisted annotation. */
function boundInvocationResult(
  methods: readonly SymbolDefinition[],
  lookup: MemberLookup,
): OwnerResult {
  if (lookup.options.useMethodBody === false || methods.length !== 1) return undefined;
  const { call, name } = lookup;
  switch (call.bound?.(methods[0], name, call.instanceBound)) {
    case 'receiver':
      return 'self';
    case 'declaring-type':
      return 'declaring-type';
    case 'super':
      return 'super-without-arguments';
    default:
      return undefined;
  }
}

function resolveMemberAtOwner(
  ownerId: string,
  lookup: MemberLookup,
  delegated: boolean,
  withoutArguments: boolean,
): OwnerResult {
  const { options, index, name } = lookup;
  const scope = index.classScopeByDefId.get(ownerId);
  // A property read uses its declared value type even when accessor definitions
  // with the same name have different invocation results.
  const direct = scope?.typeBindings.get(name);
  if (!lookup.call.invoked) {
    if (direct || !options.hoistedTypeBindingsRequireOwner) return direct;
    // Reading an owned method yields a callable. Block the fallback that
    // would append () and treat its declared result as the receiver.
    return uniqueOwnedMethods(ownerId, lookup).length > 0 ? null : undefined;
  }
  const methods = uniqueOwnedMethods(ownerId, lookup);
  const [method] = methods;
  if (!method) return direct;
  if (!hasConsistentInvocationResult(ownerId, lookup, methods, withoutArguments)) return null;
  const bound = boundInvocationResult(methods, lookup);
  if (bound !== undefined) return bound;
  const body = bodyResult(method, options);
  if (delegated && body === 'self') return body;
  const declared = declaredMemberResult(scope, methods, lookup);
  if (declared) {
    recordKnownReturnContract(method, declared, lookup);
    return declared;
  }
  if (body !== undefined) return body;
  return options.hoistedTypeBindingsRequireOwner ? null : undefined;
}

function bodyOwner(
  result: 'self' | 'declaring-type',
  ownerId: string,
  receiver: SymbolDefinition,
  lookup: MemberLookup,
): SymbolDefinition | null {
  const owner =
    result === 'self' ? receiver : declaringTypeOf(lookup.scopes, ownerId, receiver.nodeId);
  if (owner) lookup.options.recordMethodResult?.(owner);
  return owner ?? null;
}

/** The first declaring owner supplies the result. A proven parent delegation alone advances past it. */
function memberResult(
  receiver: SymbolDefinition,
  name: string,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  options: ResolveCompoundReceiverOptions,
  call: MemberCall,
): MemberResult {
  const lookup = { name, scopes, index, options, call };
  let delegated = false;
  let withoutArguments = false;
  for (const ownerId of new Set([
    receiver.nodeId,
    ...scopes.methodDispatch.mroFor(receiver.nodeId),
  ])) {
    const result = resolveMemberAtOwner(ownerId, lookup, delegated, withoutArguments);
    if (result === undefined) continue;
    if (result === 'self' || result === 'declaring-type')
      return bodyOwner(result, ownerId, receiver, lookup);
    if (result !== 'super' && result !== 'super-without-arguments') return result;
    delegated = true;
    withoutArguments = result === 'super-without-arguments';
  }
  // With no matching declaration in the hierarchy, a provider may use its
  // historical name-based module binding. A failed delegation cannot use it.
  const scope = index.classScopeByDefId.get(receiver.nodeId);
  if (
    delegated ||
    !options.hoistTypeBindingsToModule ||
    options.hoistedTypeBindingsRequireOwner ||
    !scope
  )
    return undefined;
  return findHoistedBindingInAncestors(scope, name, scopes);
}

/**
 * The return type a free-call callee declares for ITSELF — read by definition
 * identity (`producerTypeRef`), the way the chain follow types the bound form
 * `auto x = make(); x.m()` — for when the name read finds no return binding
 * under the callee's name. That happens whenever the callee arrived by a
 * channel nothing mirrors a return binding through (a namespace directive), so
 * `make().m()` dropped while the bound form beside it resolved.
 *
 * Only for a callee the name actually BINDS at the call. `findExportedDefByName`
 * falls back to the first workspace callable of that name, and reading a
 * return type off that guess typed a receiver from an unrelated module's
 * same-named factory — a confident wrong edge where the name read declined.
 */
function boundCalleeReturnType(
  fnDef: SymbolDefinition,
  name: string,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  position: TypeRef['lookupPosition'],
  index: WorkspaceResolutionIndex,
): TypeRef | undefined {
  const claim = lookupNameClaim(inScope, name, scopes, { position, purpose: 'value' });
  const identities = new Set(claim.bindings.map((binding) => binding.def.nodeId));
  return identities.size === 1 && identities.has(fnDef.nodeId)
    ? (producerTypeRef(fnDef.nodeId, scopes) ??
        index.declaredReturnTypeByCallableId.get(fnDef.nodeId))
    : undefined;
}

/** The fold position of a member typed by a binding in its class scope. */
function declaredMemberState(
  owner: SymbolDefinition,
  memberType: TypeRef,
  scopes: ScopeResolutionIndexes,
  options: ResolveCompoundReceiverOptions,
  invoked: boolean,
): FoldState {
  // A receiver-relative result is the class the member was called on,
  // which may be a subclass of the class that declares it.
  const def =
    invoked && memberType.receiverRelative === true
      ? owner
      : classOfDeclaredType(memberType, scopes, options, options.stripTypePreservingDecoration);
  // The declared type is reported even when it resolved to no class:
  // `Promise<User>` and `[]Repo` name nothing in the workspace, and an
  // await or index step unwrapping them is exactly how they become
  // resolvable. Returning `undefined` here would strand those shapes. A
  // `def` that stayed absent is reported as absent, NOT as the previous
  // owner, so nothing may fold an ordinary member off this position.
  return {
    def,
    declaredType: memberType.declaredSpelling ?? memberType.rawName,
    declaredAtScope: memberType.declaredAtScope,
    lookupPosition: memberType.lookupPosition,
  };
}

function typeOfMemberOnClass(
  owner: SymbolDefinition,
  memberName: string,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  options: ResolveCompoundReceiverOptions,
  call: MemberCall,
): FoldState | undefined {
  const member = memberResult(owner, memberName, scopes, index, options, call);
  if (!member) return undefined;
  if (isMethodResultOwner(member))
    return {
      def: member,
      declaredType: member.qualifiedName,
      declaredAtScope: index.classScopeByDefId.get(member.nodeId)?.id,
    };
  return declaredMemberState(owner, member, scopes, options, call.invoked);
}

/** What one index step yields: the element type as written, and the scope it
 *  is looked up from. `fromSubscript` marks an element read off a declared
 *  subscript, whose scope may be in another file, so the lookup position of
 *  the indexed position no longer applies to it. */
export interface IndexedElement {
  readonly spelling: string;
  readonly scope: ScopeId;
  readonly fromSubscript?: true;
  /** Concrete result resolved in the selected member's declaration scope. */
  readonly definition?: SymbolDefinition;
}

type IndexStepOptions = Pick<
  ResolveCompoundReceiverOptions,
  | 'elementTypeOf'
  | 'indexedTypeName'
  | 'subscriptMemberName'
  | 'resolveIndexedMember'
  | 'subscriptSite'
  | 'lookupOwnedMethods'
  | 'indexedTypeVisible'
  | 'qualifiedTypeLookupSpelling'
  | 'namespaceMemberVisible'
> & {
  readonly indexOrdinal?: number;
  readonly indexRoute?: Extract<ElementAccessRoute, { kind: 'index' }>;
};

/** The named type decides nothing: the written spelling answers as before. */
const STANDARD_READING = 'standard-reading';

function elementFromSpelling(
  declared: string,
  declaredAtScope: ScopeId,
  options: Pick<IndexStepOptions, 'elementTypeOf' | 'indexRoute'>,
): IndexedElement | undefined {
  const route = options.indexRoute;
  const spelling = options.elementTypeOf?.(declared, route ?? { kind: 'index' });
  if (spelling === undefined) return;
  const binding = route?.elementResult?.binding;
  return binding
    ? { spelling, scope: binding.scope, definition: binding.definition, fromSubscript: true }
    : { spelling, scope: declaredAtScope };
}

/** The types declared under exactly this name (a nested `Outer.Array` is not an
 *  `Array`) that the language lets this file see. */
function visibleDeclaredTypeElement(
  typeName: string,
  declared: string,
  declaredAtScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  options: IndexStepOptions,
): IndexedElement | undefined | typeof STANDARD_READING {
  const visible = options.indexedTypeVisible;
  const declaredTypes = [...scopes.qualifiedNames.get(typeName)]
    .map((id) => scopes.defs.get(id))
    .filter(
      (candidate): candidate is SymbolDefinition =>
        candidate !== undefined &&
        isClassLike(candidate.type) &&
        reachesNestedType(candidate, declaredAtScope, scopes, index) &&
        (visible === undefined || visible(declaredAtScope, candidate, typeName)),
    );
  const [only] = declaredTypes;
  if (only === undefined) return STANDARD_READING;
  return declaredTypes.length === 1 && visible !== undefined
    ? subscriptElement(only, declaredAtScope, scopes, index, options, declared)
    : undefined;
}

function namedTypeElement(
  typeName: string,
  declared: string,
  declaredAtScope: ScopeId,
  position: TypeRef['lookupPosition'],
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  options: IndexStepOptions,
): IndexedElement | undefined | typeof STANDARD_READING {
  const ref: TypeRef = {
    rawName: typeName,
    declaredSpelling: declared,
    declaredAtScope,
    lookupPosition: position,
    source: 'annotation',
  };
  const origin = options.qualifiedTypeLookupSpelling?.(ref, scopes);
  const originName = typeof origin === 'string' ? origin : origin?.spelling;
  // Qualification can establish a standard head which no program declaration
  // can replace. Read its argument from the original annotation.
  if (originName !== undefined && options.indexedTypeName?.(originName) === undefined) {
    return STANDARD_READING;
  }
  const qualified =
    origin === undefined
      ? undefined
      : classOfQualifiedTypeSpelling(
          ref,
          scopes,
          () => origin,
          { purpose: 'type', position },
          options.namespaceMemberVisible,
        );
  if (qualified !== undefined) {
    return qualified === null
      ? undefined
      : subscriptElement(qualified, declaredAtScope, scopes, index, options, declared);
  }
  const bound = findClassBindingInScope(declaredAtScope, typeName, scopes, undefined, {
    purpose: 'type',
    position,
    uniqueQualifiedNameFallback: false,
  });
  if (bound !== undefined) {
    return reachesNestedType(bound, declaredAtScope, scopes, index)
      ? subscriptElement(bound, declaredAtScope, scopes, index, options, declared)
      : undefined;
  }
  if (typeName.includes('.')) return undefined;
  return visibleDeclaredTypeElement(typeName, declared, declaredAtScope, scopes, index, options);
}

/**
 * The element an index step reads off a position whose declared type is
 * `declared` (#4461).
 *
 * The spelling alone is not evidence. `Array<User>` names `Array`, and a program
 * may declare its own `Array` whose subscript returns something else entirely;
 * reading `User` off the type argument then types the element as a class the
 * program never produces, and the next member lands on the wrong owner. So when
 * the language names the type a spelling applies (`indexedTypeName`), that name
 * is looked up where the position was declared first:
 *
 * - it binds a type the program declares: the element is that type's subscript
 *   return type, or nothing at all. The spelling is never consulted;
 * - it binds nothing: the type is not the program's, and the spelling answers
 *   as before, unless the name is qualified, which may name a module this
 *   lookup could not follow, or the program does declare a type of that name
 *   the file may see but the lookup could not pick one (two modules both
 *   declare it). Either way the step declines.
 *
 * A type the file binds in scope counts as the program's. Otherwise the types
 * declared under exactly that name are filtered by the language's visibility
 * rule (`indexedTypeVisible`). A module import can make another module's
 * declarations visible without binding their individual names. One visible type is
 * the program's, several decline, and none leaves the standard reading. A type
 * in a module the file does not import does not shadow the standard one, and a
 * nested `Outer.Array` is not an `Array`. Without that rule, any declaration of
 * the name makes the step decline.
 */
export function elementOfIndexStep(
  declared: string,
  declaredAtScope: ScopeId,
  position: TypeRef['lookupPosition'],
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  options: IndexStepOptions,
): IndexedElement | undefined {
  const typeName = options.indexedTypeName?.(declared);
  if (typeName !== undefined) {
    // `elementTypeOf` still runs its index-key checks (declared operator
    // parameters, standard container keys). Only the rejectOperand side
    // effect matters here — the peeled spelling is ignored when a program
    // type supplies the element via its subscript (#4461).
    options.elementTypeOf?.(declared, options.indexRoute ?? { kind: 'index' });
    const named = namedTypeElement(
      typeName,
      declared,
      declaredAtScope,
      position,
      scopes,
      index,
      options,
    );
    if (named !== STANDARD_READING) return named;
  }
  return elementFromSpelling(declared, declaredAtScope, options);
}

/**
 * Whether a bare type name used at `fromScope` can mean `type`. A type nested
 * in another (`Outer.Array`) is named `Array` only inside `Outer`; elsewhere a
 * bare `Array` is some other type, even when a lookup that over-approximates
 * visibility binds it.
 */
function reachesNestedType(
  type: SymbolDefinition,
  fromScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
): boolean {
  const ownerId = (type as { ownerId?: string }).ownerId;
  if (ownerId === undefined) return true;
  const ownerScope = index.classScopeByDefId.get(ownerId)?.id;
  for (
    let cur: ScopeId | null = fromScope;
    cur !== null;
    cur = scopes.scopeTree.getScope(cur)?.parent ?? null
  ) {
    if (cur === ownerScope) return true;
  }
  return false;
}

/**
 * When a program-declared container's subscript returns one of the owner's
 * type parameters (`get(): T` on `List<T>`), instantiate it from the
 * container spelling at the use site (`List<User>` → `User`). That is still
 * reading the subscript's return type — not peeling an argument off the
 * spelling while ignoring what the subscript produces (#4461). Return only
 * substitutions so a concrete result keeps its own declaration scope.
 */
function instantiateSubscriptReturn(
  returnSpelling: string | undefined,
  owner: SymbolDefinition,
  containerDeclared: string | undefined,
): string | undefined {
  if (returnSpelling === undefined) return undefined;
  const params = owner.typeParameters;
  const args =
    containerDeclared === undefined ? undefined : typeApplicationArguments(containerDeclared);
  if (!params?.length || !args?.length) return undefined;
  let nullable = '';
  let head = returnSpelling.trim();
  while (head.endsWith('?')) {
    nullable += '?';
    head = head.slice(0, -1).trim();
  }
  const slot = params.findIndex((parameter) => parameter.name === head);
  if (slot < 0) return undefined;
  const argument = args[slot]?.trim();
  return argument ? argument + nullable : undefined;
}

/** Resolve every viable return where it was declared. Identical spellings
 *  can denote different nested classes in two members of an overload set. */
function subscriptElement(
  owner: SymbolDefinition,
  declaredAt: ScopeId,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  options: Pick<
    IndexStepOptions,
    | 'subscriptMemberName'
    | 'lookupOwnedMethods'
    | 'resolveIndexedMember'
    | 'subscriptSite'
    | 'indexOrdinal'
    | 'indexedTypeVisible'
  >,
  containerDeclared?: string,
): IndexedElement | undefined {
  const name = options.subscriptMemberName;
  const lookup = options.lookupOwnedMethods;
  if (name === undefined || lookup === undefined) return undefined;
  const members = [
    ...new Set([owner.nodeId, ...scopes.methodDispatch.mroFor(owner.nodeId)]),
  ].flatMap((ownerId) => lookup(ownerId, name));
  // The lookup anchor names the container type as declared. The operator's
  // access is evaluated at the caller's own scope. This projection stays
  // inside the receiver fold and is never emitted as a reference.
  const source = options.subscriptSite;
  const selected =
    source === undefined
      ? undefined
      : options.resolveIndexedMember?.(owner, name, {
          name,
          kind: 'call',
          callForm: 'index',
          arity: 1,
          inScope: source.inScope,
          lookupScope: declaredAt,
          atRange: source.atRange,
          explicitReceiver: source.explicitReceiver,
          receiverChain: source.receiverChain,
          indexOrdinal: options.indexOrdinal,
        });
  if (options.resolveIndexedMember !== undefined && selected?.kind !== 'resolved') return undefined;
  // The type argument belongs to the scope that supplied the container spelling.
  // A concrete return belongs to the operator, even if the spelling is identical.
  function resultType(spelling: string | undefined, scope: ScopeId | undefined) {
    const substituted = instantiateSubscriptReturn(spelling, owner, containerDeclared);
    if (substituted !== undefined) return { spelling: substituted, scope: declaredAt };
    return spelling !== undefined && scope !== undefined ? { spelling, scope } : undefined;
  }
  if (selected?.kind === 'resolved') {
    // Prefer an explicit resultType from the language's index resolver; otherwise
    // the selected declaration's return type (including extension `get` that is
    // not in `lookupOwnedMethods`). Instantiate owner type parameters from the
    // container spelling (`List<User>` + `get(): T` → `User`).
    const rawSpelling = selected.resultType?.spelling ?? selected.definition.returnType;
    const scope =
      selected.resultType?.scope ??
      (selected.definition.ownerId !== undefined
        ? index.classScopeByDefId.get(selected.definition.ownerId)?.id
        : undefined) ??
      index.classScopeByDefId.get(owner.nodeId)?.id;
    const type = resultType(rawSpelling, scope);
    if (type) {
      return resolveIndexedResult(
        type.spelling,
        type.scope,
        scopes,
        index,
        options.indexedTypeVisible,
      );
    }
  }
  const results = members.map((declaration) => {
    const scope =
      declaration.ownerId === undefined
        ? undefined
        : index.classScopeByDefId.get(declaration.ownerId)?.id;
    const type = resultType(declaration.returnType, scope);
    return (
      type &&
      resolveIndexedResult(type.spelling, type.scope, scopes, index, options.indexedTypeVisible)
    );
  });
  const first = results[0];
  if (
    first !== undefined &&
    results.every((r) => r?.definition?.nodeId === first.definition?.nodeId)
  )
    return first;
  if (selected?.kind !== 'resolved') return undefined;
  const winner = members.findIndex((member) => member.nodeId === selected.definition.nodeId);
  return results[winner];
}

function resolveIndexedResult(
  spelling: string,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  visible: ResolveCompoundReceiverOptions['indexedTypeVisible'],
): IndexedElement | undefined {
  const claim = lookupNameClaim(scope, spelling, scopes, { purpose: 'type' });
  const claimed = new Set(
    claim.bindings.filter(({ def }) => isClassLike(def.type)).map(({ def }) => def.nodeId),
  );
  if (claimed.size > 1) return undefined;
  let definition = findClassBindingInScope(scope, spelling, scopes, undefined, {
    purpose: 'type',
    uniqueQualifiedNameFallback: false,
  });
  if (definition === undefined && visible !== undefined && !spelling.includes('.')) {
    const candidates = [...scopes.qualifiedNames.get(spelling)]
      .map((id) => scopes.defs.get(id))
      .filter(
        (d): d is SymbolDefinition =>
          d !== undefined && isClassLike(d.type) && visible(scope, d, spelling),
      );
    if (candidates.length === 1) definition = candidates[0];
  }
  if (
    definition === undefined ||
    visible?.(scope, definition, spelling) === false ||
    (!spelling.includes('.') && !reachesNestedType(definition, scope, scopes, index))
  )
    return undefined;
  return { spelling, scope, definition, fromSubscript: true };
}

/**
 * Type a receiver from its decoded structure instead of from its source text.
 *
 * Resolves the base, then folds the steps base-first, each step typed against
 * the class the previous step produced. Returns `undefined` the moment any step
 * fails to type, so the caller falls back to the existing text cascade rather
 * than receiving a partially-folded guess — a missing edge is recoverable, a
 * confidently wrong one is not.
 *
 * The base is resolved by handing it to `resolveCompoundReceiverClass`, which
 * already owns the bare-identifier path in full: type binding, static
 * class-name receivers, map-tuple sentinels, member aliases and call-result
 * aliases. A second implementation of that would drift from it.
 *
 * Called from `resolveCompoundReceiverClass` ahead of the text cascade, and only
 * when the site carries a `receiverChain` (see the `depth === 0` gate below).
 */
export function foldReceiverChain(
  chain: DecodedReceiverChain,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  options: ResolveCompoundReceiverOptions = {},
): SymbolDefinition | undefined {
  const current = foldReceiverChainState(chain, inScope, scopes, index, options);
  if (current === undefined) return undefined;
  // A chain that ended without a class returns undefined naturally — no
  // separate guard, because `def` IS the signal.
  //
  // The receiver-type report is made HERE, from the final `FoldState`, because
  // that record pairs the class with the spelling that produced it BY
  // CONSTRUCTION — same step, same lookup. The individual `classOfDeclaredType`
  // calls inside the fold also report, including from steps that were later
  // folded past, so the last of those is not reliably about the class the fold
  // returns. Reporting the final state last makes it the one that stands.
  if (current.def !== undefined && current.declaredType !== undefined) {
    options.recordReceiverType?.(current.declaredType, current.def.nodeId);
  }
  return current.def;
}

/** Where a fully folded receiver chain landed — see {@link foldReceiverChainPosition}. */
export interface FoldedReceiverPosition {
  /** The class the final position resolved to; absent when its declared type
   *  named no class in the program (`Dictionary<string, User>`, `String`). */
  readonly def: SymbolDefinition | undefined;
  /** That position's declared type AS WRITTEN, when a declaration typed it. */
  readonly declaredType: string | undefined;
  /** The scope the declared type was written in — its lookup anchor. */
  readonly declaredAtScope: ScopeId | undefined;
  /** Where that declared type was written, for lookups that depend on source order. */
  readonly lookupPosition: TypeRef['lookupPosition'];
}

/**
 * The position {@link foldReceiverChain} reaches, including a final position
 * whose declared type named no class.
 *
 * `foldReceiverChain` answers "which class", so a chain ending at a member
 * declared as `Dictionary<string, User>` reads as a miss there. That miss is
 * itself informative: every step was typed by a declaration in the program, and
 * the last one names a type the program does not contain. Exposed for the
 * receiver-origin classifier, which needs exactly that to tell a library-typed
 * receiver from an untypable one. Same fold, same declines — nothing is typed
 * here that `foldReceiverChain` would not type — and it reports nothing to
 * `recordReceiverType`.
 */
export function foldReceiverChainPosition(
  chain: DecodedReceiverChain,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  options: ResolveCompoundReceiverOptions = {},
): FoldedReceiverPosition | undefined {
  const current = foldReceiverChainState(chain, inScope, scopes, index, {
    ...options,
    recordReceiverType: undefined,
  });
  if (current === undefined) return undefined;
  return {
    def: current.def,
    declaredType: current.declaredType,
    declaredAtScope: current.declaredAtScope,
    lookupPosition: current.lookupPosition,
  };
}

/** Resolve one subscript against the container as declared. Its element can
 * itself be a container with no class until the next index step. */
function foldIndexedReceiver(
  current: FoldState,
  operand: IndexOperand | undefined,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  options: ResolveCompoundReceiverOptions,
  indexOrdinal: number,
): FoldState | undefined {
  if (current.declaredType === undefined) return undefined;
  const route = indexAccessRoute(
    operand,
    { inScope, atRange: options.indexOperandPosition ?? options.lookupPosition },
    scopes,
    current,
    options.indexOperandCheck,
    options.validatingIndexOperands,
  );
  const indexed = elementOfIndexStep(
    current.declaredType,
    current.declaredAtScope ?? inScope,
    current.lookupPosition,
    scopes,
    index,
    { ...options, indexOrdinal, indexRoute: route },
  );
  if (indexed === undefined) return undefined;
  const { spelling: element, scope: declaredAtScope } = indexed;
  // A declared subscript writes the result type at its own declaration.
  const lookupPosition = indexed.fromSubscript ? undefined : current.lookupPosition;
  const lookup = {
    purpose: 'type' as const,
    position: lookupPosition,
    onNameFallback: options.onNameFallback,
  };
  // A qualified element uses the container declaration's imports. A qualified
  // miss (null) precludes the bare-name fallback.
  const qualified =
    !indexed.definition && element.includes('.')
      ? classOfQualifiedTypeSpelling(
          {
            rawName: element,
            declaredSpelling: element,
            declaredAtScope,
            lookupPosition,
            lookupPurpose: 'type',
            source: 'annotation',
          },
          scopes,
          options.qualifiedTypeLookupSpelling,
          { ...lookup, qualifiedTypeSpellings: options.qualifiedTypeSpellings },
          options.namespaceMemberVisible,
        )
      : undefined;
  const def =
    indexed.definition ??
    (qualified === undefined
      ? findClassBindingInScope(
          declaredAtScope,
          element,
          scopes,
          options.stripTypePreservingDecoration,
          lookup,
        )
      : (qualified ?? undefined));
  if (
    def === undefined &&
    !options.validatingIndexOperands &&
    options.elementTypeOf?.(element, { kind: 'index' }) === undefined
  ) {
    return undefined;
  }
  return { def, declaredType: element, declaredAtScope, lookupPosition };
}

/** The fold behind {@link foldReceiverChain} and {@link foldReceiverChainPosition}. */
function foldReceiverChainState(
  chain: DecodedReceiverChain,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  options: ResolveCompoundReceiverOptions,
): FoldState | undefined {
  // A truncated chain is missing the head that decides the final type. The
  // producer refuses to mint one, so this is defence in depth against a
  // future producer that does.
  if (chain.truncated || (options.indexOperandCheck?.rejected ?? hasRejectedIndexOperand(chain)))
    return undefined;
  if (chain.steps.length === 0) return undefined;

  // `receiverChain` is dropped before resolving the base: it describes the
  // whole receiver, and handing it back to the resolver would re-enter this
  // fold on the base and never terminate.
  const baseDef = resolveCompoundReceiverClass(chain.baseReceiverName, inScope, scopes, index, {
    ...options,
    fieldFallback: false,
    receiverChain: undefined,
    strictBaseBinding: true,
  });
  // The base's own declared type is carried too, so a chain whose FIRST step is
  // an unwrap (`repos[0].save()` — index applied directly to the base) has the
  // container spelling available. Without it that shape declines at step 1.
  // Looked up ONLY when something will read it: the base failed to resolve (so
  // an unwrap step is the last chance), or an index step will unwrap the
  // container. `resolveCompoundReceiverClass` already walked the scope chain for
  // this same name above, so doing it unconditionally duplicated that walk on
  // every fold — and the U10 census says 86% of chains are pure field/call and
  // never read it.
  const needsBaseDeclaredType =
    baseDef === undefined || chain.steps.some((step) => step.kind === 'index');
  const baseBinding = needsBaseDeclaredType
    ? findReceiverTypeBinding(inScope, chain.baseReceiverName, scopes, {
        position: options.lookupPosition,
      })
    : undefined;

  // A base whose declared type names no class is NOT automatically a dead end:
  // `repos: User[]` binds to the literal `User[]`, which matches no class
  // because a container is not one. That position is still usable IF the next
  // step unwraps it — which is exactly what an index step does. Carrying it
  // forward with the marker lets that step recover; every other step kind
  // declines on the marker, so nothing folds against a phantom owner.
  if (baseDef === undefined && baseBinding === undefined) return undefined;
  let current: FoldState = {
    def: baseDef,
    declaredType: baseBinding?.declaredSpelling ?? baseBinding?.rawName,
    declaredAtScope: baseBinding?.declaredAtScope,
    lookupPosition: baseBinding?.lookupPosition ?? options.lookupPosition,
  };
  const callsOnValue = inferredResultForCallChain(chain, inScope, scopes, options);

  let indexOrdinal = 0;
  for (let i = 0; i < chain.steps.length; i++) {
    const step = chain.steps[i];
    // A position whose declared type named no class can only be advanced by an
    // unwrapping step. Folding an ordinary member off it would look the member
    // up on the PREVIOUS class — a wrong owner, silently.
    //
    // The language is asked FIRST whether the position's declared spelling is
    // an awaitable it can unwrap (`elementTypeOf`, route `await`). A language
    // that keeps the wrapper WHOLE in the binding (so that a member called on
    // the un-awaited value cannot be typed as a member of the result) answers,
    // and the step advances to what the wrapper yields, exactly as the index
    // step does below — whether or not a class was found for the position: a
    // class found for an awaitable spelling can only be a workspace class that
    // shares the wrapper's name, never the value the await produces.
    //
    // When the language declines, `await` IS identity, and soundly so: every
    // language whose capture layer reduces the wrapper has ALREADY done it by
    // the time a binding reaches the fold (TypeScript strips `Promise<X>`, C#
    // strips `Task<X>`), and awaiting a value that is NOT a thenable yields
    // that same value — so both regimes land on the identical answer and there
    // is nothing to distinguish. A provider without the route answers
    // `undefined` and the step stays identity.
    if (step.kind === 'await') {
      const declared = current.declaredType;
      const awaited =
        declared === undefined ? undefined : options.elementTypeOf?.(declared, { kind: 'await' });
      if (awaited === undefined) continue;
      const scopeForLookup = current.declaredAtScope ?? inScope;
      current = {
        def: findClassBindingInScope(
          scopeForLookup,
          awaited,
          scopes,
          options.stripTypePreservingDecoration,
          {
            onNameFallback: options.onNameFallback,
            position: current.lookupPosition,
            purpose: 'type',
          },
        ),
        declaredType: awaited,
        declaredAtScope: scopeForLookup,
        lookupPosition: current.lookupPosition,
      };
      continue;
    }
    if (step.kind === 'index') {
      const next = foldIndexedReceiver(
        current,
        step.operand,
        inScope,
        scopes,
        index,
        options,
        indexOrdinal,
      );
      if (next === undefined) return undefined;
      indexOrdinal++;
      current = next;
      continue;
    }
    // Construction is NOT an ordinary member lookup. `Factory.new` on a class
    // constant denotes an instance of Factory, and the cascade already encodes
    // that (`isConstructionSelectorHop`) along with the class-constant test that
    // separates it from an instance method genuinely named `new`. The fold
    // carries no such distinction — a chain step records a name, not whether its
    // base was a class reference or a value — so folding one would resolve
    // `Factory.new.run` against whatever member named `new` the lookup reaches
    // first. That turned a correct edge into a WRONG one (Ruby
    // `Factory.new.run` → `Product.run`), which is the failure mode this whole
    // line of work exists to avoid. Decline and let the cascade answer.
    //
    // Placed AFTER the name-free continues above, deliberately. When it sat
    // first, `options.constructionSyntax?.selector === step.name` compared
    // `undefined === undefined` for every await/index step in a language with no
    // construction selector, vetoing the entire fold before it ran — which is
    // why those receivers minted a chain, fired the gate, and produced no edge.
    // Position, not a guard, is what makes that unreachable: only named steps
    // get here.
    if (options.constructionSyntax?.selector === step.name) return undefined;
    if (current.def === undefined) return undefined;
    const next = typeOfMemberOnClass(current.def, step.name, scopes, index, options, {
      invoked: step.kind === 'call',
      awaited: step.kind === 'call' && chain.steps[i + 1]?.kind === 'await',
      bound: callsOnValue ?? options.invokedMethodResult,
      instanceBound: callsOnValue !== undefined,
    });
    if (next === undefined) return undefined;
    current = next;
  }
  return current;
}

/** A resolved compound receiver, together with the declared spelling that typed
 *  the position it came from — see {@link resolveCompoundReceiverTyped}. */
export interface TypedCompoundReceiver {
  readonly fromMethodResult?: boolean;
  readonly def: SymbolDefinition;
  /**
   * The receiver's declared type AS WRITTEN (`IValidator<string>`), or
   * `undefined` where the route that answered had no declared type to report — a
   * construction expression, a namespace target, a static class receiver. The
   * fan-out reads its generic arguments off this and restores the unfiltered
   * behaviour when it is absent, so declining is always safe (#2912).
   */
  readonly declaredSpelling: string | undefined;
}

/**
 * {@link resolveCompoundReceiverClass}, paired with the spelling that typed the
 * position (#2912).
 *
 * The sink is created and read HERE, per call, which is the whole point: a
 * recorder that outlives one resolution has to be reset by hand before every
 * call, and the retry shapes in this pass make two calls in a row — a reset
 * missed at one of them silently attributes the previous receiver's spelling to
 * this one. A local cannot be forgotten.
 *
 * The def-id guard is the second half. Lookups that lost — an MRO walk that
 * moved on, a fold step later folded past — report too, so a report counts only
 * when it names the class actually returned. `foldReceiverChain` reports its
 * final state last for exactly this reason, so the structural route wins.
 */
export function resolveCompoundReceiverTyped(
  receiverText: string,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  options: ResolveCompoundReceiverOptions = {},
): TypedCompoundReceiver | undefined {
  let methodOwner: SymbolDefinition | undefined;
  let spelling: string | undefined;
  let spellingDefId: string | undefined;
  const def = resolveCompoundReceiverClass(receiverText, inScope, scopes, index, {
    ...options,
    recordMethodResult: (owner) => {
      methodOwner = owner;
    },
    recordReceiverType: (reported, defId) => {
      spelling = reported;
      spellingDefId = defId;
    },
  });
  if (def === undefined) return undefined;
  return {
    def,
    ...(methodOwner?.nodeId === def.nodeId ? { fromMethodResult: true } : {}),
    declaredSpelling: spellingDefId === def.nodeId ? spelling : undefined,
  };
}

function matchingReceiverSteps(chain: DecodedReceiverChain | undefined, parts: readonly string[]) {
  if (!chain || chain.truncated || !chain.steps.length || chain.steps.length >= parts.length)
    return undefined;
  const base = parts.slice(0, parts.length - chain.steps.length).join('.');
  return base === chain.baseReceiverName ? chain.steps : undefined;
}

/** A proven invalid subscript returns null. A missing type leaves the other
 * compound receiver lookups available to the caller. */
function foldCapturedReceiver(
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  options: ResolveCompoundReceiverOptions,
): SymbolDefinition | null | undefined {
  // memberAfter identifies the last operand by reference. Preserve the
  // validation walk's objects, including for repeated identical subscripts.
  const decoded = options.indexOperandCheck?.chain ?? decodeReceiverChain(options.receiverChain);
  if (!decoded) return undefined;
  const indexOperandCheck = options.indexOperandCheck ?? IndexOperandCheck.forChain(decoded);
  const folded = foldReceiverChain(decoded, inScope, scopes, index, {
    ...options,
    indexOperandCheck,
  });
  return indexOperandCheck?.rejected ? null : folded;
}

export function resolveCompoundReceiverClass(
  receiverText: string,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  options: ResolveCompoundReceiverOptions = {},
  depth = 0,
): SymbolDefinition | undefined {
  const classScopeByDefId = index.classScopeByDefId;
  if (depth > COMPOUND_RECEIVER_MAX_DEPTH) return undefined;
  const text = receiverText.trim();
  if (text.length === 0) return undefined;
  if (options.namespaceTargetsAt !== undefined) {
    const namespaceTargets = options.namespaceTargetsAt(inScope, options.lookupPosition);
    if (namespaceTargets !== options.namespaceTargets) options = { ...options, namespaceTargets };
  }
  const fieldFallback = options.fieldFallback ?? true;

  // ── Structural fold, ahead of the text cascade ───────────────────
  // When the capture layer produced a chain for this site, type the receiver
  // from that structure. The cascade below dispatches on enumerated textual
  // shapes, so every new spelling (`?.`, `!`, `<T>`, `->`) needs another branch;
  // the AST already knew the answer and the chain carries it.
  //
  // Only at depth 0 — the chain describes THIS site's receiver, not the inner
  // expressions the cascade recurses into.
  //
  // An incomplete fold leaves the text cascade available. A provider that
  // proved a subscript invalid rules out every member of that receiver.
  if (depth === 0 && options.receiverChain !== undefined) {
    const folded = foldCapturedReceiver(inScope, scopes, index, options);
    if (folded === null) return undefined;
    if (folded !== undefined) return folded;
  }

  // ── Pre-processing: strip C-style cast expressions (opt-in) ──────
  // Cast-wrapped receivers like ((Type)((Object)this.field)).method()
  // produce parenthesized-expression receiver text. For languages that
  // opt in via `stripReceiverCastExpressions`, peel outer (Type)
  // layers so the resolver sees the actual receiver (e.g. this.field)
  // — `stripCastWrappers` documents the classification rules. When
  // the toggle is off, the text reaches the resolver untouched and no
  // cast logic runs.
  let workingText = text;
  if (options.stripReceiverCastExpressions === true && text.startsWith('(')) {
    const assertionCasts = options.castsAreTypeAssertions === true;
    const stripped =
      assertionCasts && GROUPED_CALL_RE.test(text)
        ? { workingText: text, castType: undefined, unresolvableCast: false }
        : stripCastWrappers(text);
    // A recognized cast whose target type cannot be looked up here:
    // the only safe outcome is to resolve nothing — falling through
    // to the pre-cast expression's own declared type would emit a
    // confident wrong edge.
    if (stripped.unresolvableCast) return undefined;
    workingText = stripped.workingText;
    // A captured cast type names the exact receiver type for method
    // resolution — the cast narrows the receiver's declared type, so
    // resolve to the CAST type, not the underlying expression's type.
    // Under `castsAreTypeAssertions` construction evidence wins instead:
    // an inline or bound construction keeps its class, and a field or
    // call-chain operand whose own class differs resolves nothing.
    // An inline construction (`new Repo() as unknown as Other`) is certain evidence of
    // the runtime class, so the assertion never overrides it.
    const keyword = options.constructionSyntax?.keyword;
    if (
      assertionCasts &&
      stripped.castType !== undefined &&
      keyword !== undefined &&
      startsWithConstructionKeyword(workingText, keyword)
    ) {
      const built = resolveCompoundReceiverClass(
        workingText,
        inScope,
        scopes,
        index,
        options,
        depth + 1,
      );
      if (built !== undefined) return built;
    }
    // A type assertion cannot change what a value was constructed as. Keep the
    // construction evidence and ignore the conflicting assertion.
    const constructedAs =
      assertionCasts && stripped.castType !== undefined && SIMPLE_CAST_TYPE_RE.test(workingText)
        ? findReceiverTypeBinding(inScope, workingText, scopes, {
            position: options.lookupPosition,
          })
        : undefined;
    if (stripped.castType !== undefined && constructedAs?.source !== 'constructor-inferred') {
      const cls = findClassBindingInScope(inScope, stripped.castType, scopes, undefined, {
        onNameFallback: options.onNameFallback,
        position: options.lookupPosition,
        purpose: assertionCasts ? 'type' : 'value',
      });
      if (cls !== undefined) {
        // A field or call-chain operand carries no record of how its value was built,
        // so a constructed `A` asserted as `B` would otherwise resolve to `B`. When the
        // operand's own class is known and differs, the evidence conflicts: resolve nothing.
        if (assertionCasts && (workingText.includes('.') || workingText.includes('('))) {
          const operandClass = resolveCompoundReceiverClass(
            workingText,
            inScope,
            scopes,
            index,
            options,
            depth + 1,
          );
          if (operandClass !== undefined && operandClass.nodeId !== cls.nodeId) return undefined;
        }
        return cls;
      }
      if (assertionCasts) return undefined;
    }
  }

  // ── End pre-processing ─────────────────────────────────────────

  // Bare identifier — resolve via typeBinding first, then fall back to
  // a direct class-name lookup. The class-name fallback handles
  // "static receiver" shapes like `UserService.findUser()` where
  // `UserService` isn't a variable but a class imported into scope.
  if (!workingText.includes('.') && !workingText.includes('(')) {
    const mapTuple = parseMapTupleSentinel(workingText);
    if (mapTuple !== null) {
      const rhsTb = findReceiverTypeBinding(inScope, mapTuple.rhs, scopes, {
        position: options.lookupPosition,
      });
      if (rhsTb === undefined) return undefined;
      const arg = extractShallowMapTypeArgByIndex(rhsTb.rawName, mapTuple.tupleIdx);
      if (arg === undefined) return undefined;
      return findClassBindingInScope(rhsTb.declaredAtScope, arg, scopes, undefined, {
        onNameFallback: options.onNameFallback,
        position: rhsTb.lookupPosition,
        purpose: rhsTb.lookupPurpose ?? 'type',
      });
    }

    // A language may declare that `this` IS the enclosing class rather than a
    // per-function-scope binding (`ScopeResolver.resolveThisViaEnclosingClass`,
    // the same flag Case 0.5 in `receiver-bound-calls` uses for a BARE `this`
    // receiver). Such a language synthesizes no `this` typeBinding anywhere, so
    // a chain whose BASE is `this` — `this->repo.save(u)`, `this.repo.save(u)` —
    // had no way to seed its head and folded to nothing. Measured for the
    // NON-generic control too, so it was never a generics gap.
    // Placed before the typeBinding read: a language that DOES bind `this` per
    // function scope never sets the flag, so nothing else can reach this.
    if (workingText === 'this' && options.resolveThisViaEnclosingClass === true) {
      const enclosing = findEnclosingClassDef(inScope, scopes);
      if (enclosing !== undefined) return enclosing;
    }

    const tb = findReceiverTypeBinding(inScope, workingText, scopes, {
      position: options.lookupPosition,
    });
    if (tb !== undefined) {
      // Map for-of: binding name is `user` but rawType is
      // `__MAP_TUPLE_i__:entries` (see captures.ts) — same extraction as
      // the literal-sentinel branch above.
      const boundMapTuple = parseMapTupleSentinel(tb.rawName);
      if (boundMapTuple !== null) {
        const rhsTb = findReceiverTypeBinding(inScope, boundMapTuple.rhs, scopes, {
          position: options.lookupPosition,
        });
        if (rhsTb === undefined) return undefined;
        const arg = extractShallowMapTypeArgByIndex(rhsTb.rawName, boundMapTuple.tupleIdx);
        if (arg === undefined) return undefined;
        return findClassBindingInScope(rhsTb.declaredAtScope, arg, scopes, undefined, {
          onNameFallback: options.onNameFallback,
          position: rhsTb.lookupPosition,
          purpose: rhsTb.lookupPurpose ?? 'type',
        });
      }

      const viaTb = classOfDeclaredType(tb, scopes, options, options.stripTypePreservingDecoration);
      if (viaTb !== undefined) return viaTb;
      options.recordUnresolvedType?.(tb);

      // A written type that names no class is not a callable alias. Appending
      // () would turn an unresolved annotation into an invented invocation.
      if (tb.lookupPurpose === 'type') return undefined;

      const invokedCallee = invokedMemberBinding(tb);
      if (invokedCallee) {
        return resolveCompoundReceiverClass(
          invokedCallee,
          tb.declaredAtScope,
          scopes,
          index,
          {
            ...options,
            lookupPosition: tb.lookupPosition,
            receiverChain: undefined,
            inferBoundMethodResults: methodResultForBinding(tb, options.inferBoundMethodResults),
          },
          depth + 1,
        );
      }

      // Member-alias / call-result shapes store the RHS path on rawName
      // (`user.address`, `addr.getCity`) — resolve as a compound chain.
      if (tb.rawName.includes('.') && !tb.rawName.includes('(')) {
        const dotted = resolveCompoundReceiverClass(
          tb.rawName,
          tb.declaredAtScope,
          scopes,
          index,
          { ...options, lookupPosition: tb.lookupPosition, receiverChain: undefined },
          depth + 1,
        );
        if (dotted !== undefined) return dotted;
        const dottedCall = resolveCompoundReceiverClass(
          `${tb.rawName}()`,
          tb.declaredAtScope,
          scopes,
          index,
          {
            ...options,
            lookupPosition: tb.lookupPosition,
            receiverChain: undefined,
            inferBoundMethodResults: undefined,
            useMethodBody: false,
          },
          depth + 1,
        );
        if (dottedCall !== undefined) return dottedCall;
      }

      // Callable alias (`const user = getUser()` → type rawName `getUser`)
      if (!tb.rawName.includes('.') && !tb.rawName.includes('(')) {
        const callAlias = resolveCompoundReceiverClass(
          `${tb.rawName}()`,
          tb.declaredAtScope,
          scopes,
          index,
          { ...options, lookupPosition: tb.lookupPosition, receiverChain: undefined },
          depth + 1,
        );
        if (callAlias !== undefined) return callAlias;
      }

      // Compound member-call alias: rawName has both `.` and `()`
      // (`user = Factory.get_user()` → rawName `Factory.get_user()`).
      // Recurse into the compound resolver with the raw compound
      // expression so the mixed-chain parser can split at top-level
      // `.` and resolve the receiver + method return type.
      if (tb.rawName.includes('.') && tb.rawName.includes('(')) {
        const compound = resolveCompoundReceiverClass(
          tb.rawName,
          tb.declaredAtScope,
          scopes,
          index,
          { ...options, lookupPosition: tb.lookupPosition, receiverChain: undefined },
          depth + 1,
        );
        if (compound !== undefined) return compound;
      }
    }
    // Mirror the dotted-chain head rule below (`headType ? … : …`): a binding
    // that EXISTS but resolves to no class means "not a typed receiver", not
    // "try the class namespace instead". Only the structural fold opts in; the
    // cascade keeps its historical fallthrough so no existing edge moves.
    if (tb !== undefined && options.strictBaseBinding === true) return undefined;
    return findClassBindingInScope(inScope, workingText, scopes, undefined, {
      onNameFallback: options.onNameFallback,
      position: options.lookupPosition,
      purpose: 'value',
    });
  }

  // Trailing `()` — call expression. Strip it and resolve the function
  // expression's return type. We only handle the canonical `f()` /
  // `obj.method()` shape; nested-arg expressions like `f(g())` are
  // out of scope for V1 (depth-capped recursion catches infinite loops).
  if (workingText.endsWith(')')) {
    const openIdx = matchingOpenParen(workingText);
    if (openIdx === -1) return undefined;
    const fnExpr = workingText.slice(0, openIdx).trim();
    if (fnExpr.length === 0) return undefined;

    // A keyword-marked construction is never an `obj.method()` call, even when
    // the type is qualified (`new ns.Service()`), so it must be resolved before
    // the dot-split below routes it into member resolution (#2708).
    const keyword = options.constructionSyntax?.keyword;
    if (keyword !== undefined && startsWithConstructionKeyword(fnExpr, keyword)) {
      return resolveConstructionExpressionClass(fnExpr, inScope, scopes, index, options);
    }

    const lastDot = fnExpr.lastIndexOf('.');
    if (lastDot === -1) {
      // Free call `name()`. Look up function in scope, then its
      // return-type typeBinding (which lives in the function's
      // enclosing scope per the language's return-type hoist rule).
      const fnDef = findExportedDefByName(fnExpr, inScope, scopes, index, {
        position: options.lookupPosition,
        purpose: 'value',
      });
      if (fnDef !== undefined) {
        const retType =
          findReceiverTypeBinding(inScope, fnExpr, scopes, {
            position: options.lookupPosition,
          }) ??
          boundCalleeReturnType(fnDef, fnExpr, inScope, scopes, options.lookupPosition, index);
        const viaReturn =
          retType === undefined ? undefined : classOfReturnType(retType, scopes, options);
        if (viaReturn !== undefined) return viaReturn;
      } else {
        // A qualified callee (`rp::make`, from `rp::make().m()` or the binding
        // `auto x = rp::make()`) binds no name; its definition comes from the
        // language's qualified-member lookup — the qualifier is the evidence —
        // and its return type from that definition's own declaration.
        const qualifiedDef = options.resolveQualifiedCallee?.(
          fnExpr,
          inScope,
          options.lookupPosition,
          workingText.slice(openIdx + 1, -1),
        );
        const retType =
          qualifiedDef === undefined ? undefined : producerTypeRef(qualifiedDef.nodeId, scopes);
        const viaReturn =
          retType === undefined ? undefined : classOfReturnType(retType, scopes, options);
        if (viaReturn !== undefined) return viaReturn;
      }
      // Inline construction — `Service(db).m()` / `new Service(db).m()`.
      // The constructed value IS the receiver, so there is no binding to
      // read a type off; the return-type path above cannot help either,
      // because a class has no return-type binding. Type it from the
      // class the callee names (#2708). A type application (`Stack(u8)
      // .init()`) reaches here too: its callee returns `type`, which binds
      // nothing.
      return resolveConstructionExpressionClass(fnExpr, inScope, scopes, index, options);
    }

    // `obj.method()` — resolve obj's class, look up method's return
    // type on that class scope (or the MRO).
    const objExpr = fnExpr.slice(0, lastDot);
    const methodName = fnExpr.slice(lastDot + 1);
    let unresolvedObjectType: TypeRef | undefined;
    const objClass = resolveCompoundReceiverClass(
      objExpr,
      inScope,
      scopes,
      index,
      {
        ...options,
        recordUnresolvedType: (type) => {
          unresolvedObjectType ??= type;
        },
      },
      depth + 1,
    );
    if (objClass === undefined) {
      const accessed =
        unresolvedObjectType &&
        classOfAccessedElement(unresolvedObjectType, methodName, scopes, options);
      if (accessed !== undefined) return accessed ?? undefined;
      // A verified namespace-qualified bare constructor is syntactically
      // indistinguishable from an untyped member call here. Only the namespace
      // map makes the constructor interpretation safe.
      if (options.namespaceTargets?.has(objExpr) === true) {
        // A namespace function with a return annotation types the call like a
        // named import of that function (#3498).
        const returned = namespaceCallReturnType(fnExpr, inScope, scopes, options.lookupPosition);
        const viaReturn =
          returned === undefined ? undefined : classOfReturnType(returned, scopes, options);
        if (viaReturn !== undefined) return viaReturn;
        return resolveConstructionExpressionClass(fnExpr, inScope, scopes, index, options);
      }
      // A dotted callee path only the provider can read (`com.acme.mod.make()`,
      // #3498): `objExpr` resolved to no class because it names no value.
      const returned = qualifiedCalleeReturnType(
        fnExpr,
        inScope,
        scopes,
        options.resolveQualifiedCallee,
        workingText.slice(openIdx + 1, -1),
        options.lookupPosition,
      );
      return returned === undefined ? undefined : classOfReturnType(returned, scopes, options);
    }

    // Does `objExpr` name the CLASS ITSELF (`Factory.new`) rather than a
    // value whose type is that class (`factory.new`)? Only the former is
    // a construction — see the selector fallback below. A bare identifier
    // that resolves straight to the class binding is the class constant;
    // anything reached through a typeBinding is an instance.
    const objIsClassConstant =
      !objExpr.includes('(') &&
      !objExpr.includes('.') &&
      findClassBindingInScope(inScope, objExpr, scopes, undefined, {
        onNameFallback: options.onNameFallback,
        position: options.lookupPosition,
        purpose: 'value',
      })?.nodeId === objClass.nodeId;

    // Selector-form construction — `Factory.new.do_work` (#2708). Gated on the
    // receiver naming the CLASS: `factory.new` is an ordinary call to a member
    // named `new` on an instance, and reading that as construction replaced a
    // correct edge with a wrong one. For the class constant, construction wins
    // over any recorded binding for the selector, because a member named `new`
    // on a class is an instance method Ruby never reaches through the constant
    // (see the contract's KNOWN LIMITATION note for the `def self.new` case).
    if (isConstructionSelectorHop(methodName, objClass, objIsClassConstant, options)) {
      return objClass;
    }

    const member = memberResult(objClass, methodName, scopes, index, options, {
      invoked: true,
      bound: inferredResultOnValue(objExpr, objIsClassConstant, inScope, scopes, options),
    });
    if (member === null) return undefined;
    if (isMethodResultOwner(member)) return member;
    let retType = member;
    let receiverClass = objClass;
    if (retType === undefined && fieldFallback) {
      const objCs = classScopeByDefId.get(objClass.nodeId);
      if (objCs !== undefined) {
        for (const [, fieldType] of objCs.typeBindings) {
          const fieldClass = findClassBindingInScope(
            fieldType.declaredAtScope,
            fieldType.rawName,
            scopes,
            undefined,
            { onNameFallback: options.onNameFallback },
          );
          if (fieldClass === undefined) continue;
          const fcs = classScopeByDefId.get(fieldClass.nodeId);
          const candidate = fcs?.typeBindings.get(methodName);
          if (candidate !== undefined) {
            retType = candidate;
            receiverClass = fieldClass;
            break;
          }
        }
      }
    }

    // `Map<K,V>.values()` / `this.repos.values()` — lib `Map` often has no
    // parsed return-type binding; infer `V` from the receiver field's
    // `Map<…>` annotation when the method is `values`.
    if (retType === undefined && methodName === 'values') {
      const mapVal = resolveMapValueTypeNameFromPrefix(objExpr, inScope, scopes, index, options);
      if (mapVal !== undefined) {
        retType = {
          rawName: mapVal,
          declaredAtScope: inScope,
          source: 'return-annotation',
        };
      }
    }

    if (retType === undefined) return undefined;
    if (retType.receiverRelative === true) return receiverClass;
    return classOfReturnType(retType, scopes, options);
  }

  // Mixed dotted + call chain: `obj.field.method().field.method()…`.
  // Split at top-level `.` (those NOT inside balanced `(...)`) so a
  // middle segment like `getUser()` stays intact. Each segment is
  // either a bare identifier `field` OR `method(...)` — the former
  // resolves via the current class's typeBindings (field → type),
  // the latter resolves via the current class's typeBindings
  // (method return-type). We accept both on each hop because class
  // scopes store both method return types and field types under
  // `typeBindings` keyed by the member name.
  // The walk types each segment in turn, and none of them is the whole chain.
  if (options.recordUnresolvedType) options = { ...options, recordUnresolvedType: undefined };
  const parts = splitChainAtTopLevel(workingText);
  const receiverChain =
    depth === 0
      ? (options.indexOperandCheck?.chain ?? decodeReceiverChain(options.receiverChain))
      : undefined;
  const syntaxSteps = matchingReceiverSteps(receiverChain, parts);

  // Language-specific collection-accessor suffix (C#'s `data.Values`
  // on Dictionary<K,V>, etc.). When the provider hook recognizes
  // the final segment and unwraps the receiver's generic, return
  // the element class directly. Resolved before the field-walk
  // because Dictionary-family types aren't local class defs.
  if (options.elementTypeOf !== undefined && parts.length >= 2) {
    const last = parts[parts.length - 1];
    const headInner = parts[0];
    if (last === undefined || headInner === undefined) return undefined;
    const prefix = parts.slice(0, -1).join('.');
    let prefixType: TypeRef | undefined;
    if (parts.length === 2) {
      prefixType = findReceiverTypeBinding(inScope, prefix, scopes, {
        position: options.lookupPosition,
      });
    } else {
      // Recursive resolution: walk the prefix as a dotted class chain
      // to find its typeRef. We need the TypeRef (not the class def)
      // because the hook inspects the raw generic args (e.g.
      // `Dictionary<string, User>`).
      let cur = findReceiverTypeBinding(inScope, headInner, scopes, {
        position: options.lookupPosition,
      });
      for (let i = 1; i < parts.length - 1 && cur !== undefined; i++) {
        const segment = parts[i];
        if (segment === undefined) break;
        const cls = findClassBindingInScope(cur.declaredAtScope, cur.rawName, scopes, undefined, {
          onNameFallback: options.onNameFallback,
          position: cur.lookupPosition,
          purpose: cur.lookupPurpose ?? 'type',
        });
        if (cls === undefined) {
          cur = undefined;
          break;
        }
        const cs = classScopeByDefId.get(cls.nodeId);
        cur = cs?.typeBindings.get(segment);
      }
      prefixType = cur;
    }
    const accessed = prefixType && classOfAccessedElement(prefixType, last, scopes, options);
    if (accessed !== undefined) return accessed ?? undefined;
  }

  const head = parts[0];
  if (head === undefined) return undefined;
  const headMemberName = stripCallParens(head);
  const headType = findReceiverTypeBinding(inScope, headMemberName, scopes, {
    position: options.lookupPosition,
  });
  // The typed arm reads a DECLARED TYPE and so goes through the grounded lookup
  // (see {@link classOfDeclaredType}); the untyped arm resolves the head NAME as
  // the source WROTE it — a static class receiver — which was never erased and
  // keeps the bare lookup.
  //
  // NO MEASURED CASE OF ITS OWN, and that is worth saying plainly: every fixture
  // reaching here has an un-erased head (`self`, `this`, a local), for which the
  // two lookups are the same call. It is changed because leaving one of five
  // sibling reads of a `TypeRef` on the ungrounded lookup is precisely how the
  // hole below survived — three were wired, two were not, and only one of the
  // two had a fixture. See `classOfDeclaredType` for why this cannot change a
  // `TypeRef` that was never reduced.
  let currentClass: SymbolDefinition | undefined = headType
    ? classOfDeclaredType(headType, scopes, options)
    : findClassBindingInScope(inScope, headMemberName, scopes, undefined, {
        onNameFallback: options.onNameFallback,
        position: options.lookupPosition,
        purpose: 'value',
      });
  // Whether the walk currently sits on the CLASS ITSELF rather than on a
  // value of that class. Seeded true only when the head resolved straight to
  // a class binding (`Factory.new…`); a head reached through a typeBinding
  // (`factory = Factory.new` then `factory.new…`) is already an instance.
  // Every hop past the head yields a value, so it clears below (#2708).
  let currentIsClassConstant = headType === undefined && currentClass !== undefined;
  // Head seed for a literal `this` head with no receiver typeBinding in
  // scope: languages synthesize `this` typeBindings per function scope,
  // so a chain site outside any function scope (a field initializer or
  // an instance initializer block) has none — there, the enclosing
  // class definition IS the receiver type. Restricted to initializer
  // contexts (no Function scope between the site and its class): a
  // Function scope WITHOUT a `this` typeBinding means the language
  // deliberately left `this` unbound there (object-literal methods,
  // nested plain functions, static contexts), and seeding the
  // lexically enclosing class would fabricate edges. Head resolution
  // only; the per-segment walk below is shared with every other
  // chain shape.
  //
  // A language may ALSO declare that `this` is always the enclosing class —
  // `ScopeResolver.resolveThisViaEnclosingClass`, the same flag Case 0.5 in
  // `receiver-bound-calls` already uses for a bare `this` receiver. Such a
  // language deliberately synthesizes no `this` typeBinding anywhere, so the
  // initializer-context test above can never be true inside a method body and
  // every `this->field.m()` / `this.field.m()` chain folded to nothing —
  // measured for the NON-generic control too, so it was never a generics gap.
  // Reading the provider flag keeps the rule language-free: a language that
  // does bind `this` per function scope does not set it, and is unaffected.
  if (
    currentClass === undefined &&
    headType === undefined &&
    headMemberName === 'this' &&
    (isInitializerContext(inScope, scopes) || options.resolveThisViaEnclosingClass === true)
  ) {
    currentClass = findEnclosingClassDef(inScope, scopes);
  }
  // `const user = getUser(); user.address` — the typeBinding for `user`
  // is an alias to the callee name (`getUser`), not a class. When
  // `findClassBinding` on that rawName fails, treat it as a zero-arg
  // call so return-type hoisting resolves to the class (`User`).
  if (
    currentClass === undefined &&
    headType !== undefined &&
    !headType.rawName.includes('.') &&
    !headType.rawName.includes('(')
  ) {
    currentClass = resolveCompoundReceiverClass(
      `${headType.rawName}()`,
      inScope,
      scopes,
      index,
      options,
      depth + 1,
    );
  }
  // Construction in the chain HEAD — `new Service().inner.doWork()` (#2708).
  // The head arrives as `new Service()`, which `stripCallParens` reduces to
  // `new Service`: no binding and no class of that name, so the walk was never
  // seeded and the whole chain resolved to nothing. A constructed value is an
  // instance, so `currentIsClassConstant` correctly stays false here.
  if (currentClass === undefined) {
    currentClass = resolveConstructionExpressionClass(
      headMemberName,
      inScope,
      scopes,
      index,
      options,
    );
  }
  // Namespace-qualified chain head — `opmod.Op.lookup` / `hub.sub.Thing.x`:
  // no binding and no class named `opmod`, but the LONGEST prefix the
  // language's chain walk accepts as a class seeds the walk (the class
  // itself, so a variant / static member hop is read off the class scope),
  // and the remaining segments are walked as members. Longest first: the
  // prefix is a class, not a value, and `a.B.C` must seed at `C`, not stop
  // at `B` and read `C` as a member of it. The whole receiver may be the
  // class (`opmod.Op` — no member segment left), exactly as a bare class
  // name head resolves to the class constant above.
  let firstHop = 1;
  if (currentClass === undefined && headType === undefined && options.resolveQualifiedClass) {
    for (let k = parts.length; k >= 2; k--) {
      const prefix = parts.slice(0, k).join('.');
      if (prefix.includes('(')) continue;
      const seeded = options.resolveQualifiedClass(prefix, inScope, options.lookupPosition);
      if (seeded === undefined) continue;
      currentClass = seeded;
      currentIsClassConstant = true;
      firstHop = k;
      break;
    }
  }

  for (let i = firstHop; i < parts.length && currentClass !== undefined; i++) {
    const segment = parts[i];
    if (segment === undefined) break;
    const memberName = stripCallParens(segment);
    // Selector-form construction mid-chain — `Factory.new.do_work`, including
    // the parenthesis-less spelling that never reaches the call branch above
    // (#2708). Gated on the walk sitting on the CLASS itself: after
    // `factory = Factory.new`, `factory.new` is an ordinary instance-member
    // call and must keep normal resolution.
    if (isConstructionSelectorHop(memberName, currentClass, currentIsClassConstant, options)) {
      // Constructing yields an INSTANCE of the same class: the walk stays on
      // `currentClass` but no longer sits on the class constant.
      currentIsClassConstant = false;
      continue;
    }
    // A selector may have deferred a structurally captured call to this walk.
    // Its source may omit parentheses, while an ordinary member read is never an invocation.
    const syntaxStep = syntaxSteps?.at(i - parts.length);
    const invoked =
      segment.includes('(') || (syntaxStep?.kind === 'call' && syntaxStep.name === memberName);
    const memberType = memberResult(currentClass, memberName, scopes, index, options, { invoked });
    if (memberType === null) return undefined;
    if (isMethodResultOwner(memberType)) {
      currentClass = memberType;
      currentIsClassConstant = false;
      continue;
    }
    if (memberType === undefined) {
      // Trailing segment may be a method name without `()` — e.g.
      // `this.repos.values` from a for-of iterable capture. Try the
      // call-shaped resolver before giving up.
      if (!invoked) {
        const prefix = parts.slice(0, i).join('.');
        const asCall = resolveCompoundReceiverClass(
          `${prefix}.${memberName}()`,
          inScope,
          scopes,
          index,
          { ...options, inferBoundMethodResults: undefined, useMethodBody: false },
          depth + 1,
        );
        if (asCall !== undefined) return asCall;
      }
      return undefined;
    }
    // THE MEASURED HOLE (#2833 follow-up). This is the cascade's copy of the
    // fold's member step, and it read the possibly-erased `rawName` directly.
    // A Python `self.m.save(u)` whose fold step refused `Mapped[User]` on
    // grounds fell through here — a declined fold is documented as "no answer",
    // never a veto — and this walk re-minted `other.py:Mapped` from the
    // workspace index. Same rule, same lookup, so the two routes now agree.
    let nextClass =
      memberType.receiverRelative === true && invoked
        ? currentClass
        : classOfDeclaredType(memberType, scopes, options);
    if (nextClass === undefined) {
      const fromMap = unwrapMapValueToClass(memberType, scopes, options.onNameFallback);
      if (fromMap !== undefined) nextClass = fromMap;
    }
    currentClass = nextClass;
    currentIsClassConstant = false;
  }
  return currentClass;
}

/**
 * The class a member of a container type yields, by the provider's accessor
 * route. `null` when the provider names an element that is no class here, and
 * `undefined` when the member is no accessor of that type.
 *
 * `rawName`, not `declaredSpelling`, and deliberately: the accessor route only
 * fires on a type application every provider's capture-time normalization
 * leaves ALONE (`Dictionary<K,V>`), so the two are the same string here, and
 * reading the spelling would change nothing except to widen an unmeasured
 * surface.
 */
function classOfAccessedElement(
  container: TypeRef,
  member: string,
  scopes: ScopeResolutionIndexes,
  options: ResolveCompoundReceiverOptions,
): SymbolDefinition | null | undefined {
  const element = options.elementTypeOf?.(container.rawName, { kind: 'accessor', name: member });
  if (element === undefined) return undefined;
  return (
    findClassBindingInScope(container.declaredAtScope, element, scopes, undefined, {
      onNameFallback: options.onNameFallback,
      position: container.lookupPosition,
      purpose: container.lookupPurpose ?? 'type',
    }) ?? null
  );
}

/**
 * Split a chain expression like `a.b().c.d()` at top-level `.`
 * separators — i.e. `.` characters NOT nested inside balanced
 * `(...)`, `[...]`, or `<...>` delimiters. Returns the segments in
 * order: `['a', 'b()', 'c', 'd()']`. Malformed input falls back to
 * a plain `split('.')`.
 */
function splitChainAtTopLevel(text: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let last = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '(' || ch === '[' || ch === '<') depth++;
    else if (ch === ')' || ch === ']' || ch === '>') depth = Math.max(0, depth - 1);
    else if (ch === '.' && depth === 0) {
      out.push(text.slice(last, i));
      last = i + 1;
    }
  }
  out.push(text.slice(last));
  // Guard against pathological input (`a.` / `.a`) — drop empties.
  return out.filter((s) => s.length > 0);
}

/**
 * Strip a trailing `(...)` from a chain segment so typeBinding lookup
 * uses the member name: `'getUser()'` → `'getUser'`. Leaves bare
 * identifiers (`'address'`) unchanged. Arguments inside the parens
 * are discarded — the compound resolver is return-type only.
 */
function stripCallParens(segment: string): string {
  if (!segment.endsWith(')')) return segment;
  const open = segment.indexOf('(');
  if (open === -1) return segment;
  return segment.slice(0, open);
}

/** A captured call may retain its callee alone, including any calls within its receiver. */
export function invokedMemberBinding(binding: TypeRef): string | undefined {
  const callee = binding.rawName;
  if (binding.source === 'constructor-inferred' && callee.includes('.') && !callee.endsWith(')'))
    return `${callee}()`;
}

/** A constructor-inferred binding records a callee, including one with a compound receiver. */
export function methodResultForBinding(
  binding: TypeRef,
  lookup: MethodResultLookup | undefined,
): MethodResultLookup | undefined {
  return binding.source === 'constructor-inferred' ? lookup : undefined;
}

/** The structural fold must prove the same value receiver as the text fallback. */
function inferredResultForCallChain(
  chain: DecodedReceiverChain,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  options: ResolveCompoundReceiverOptions,
): MethodResultLookup | undefined {
  if (!options.inferBoundMethodResults || !chain.steps.every((step) => step.kind === 'call'))
    return undefined;
  return inferredResultOnValue(chain.baseReceiverName, false, inScope, scopes, options);
}

/** Fetching a method through a class leaves its receiver unbound. Determine whether this expression supplies one. */
function inferredResultOnValue(
  expression: string,
  isClassConstant: boolean,
  scope: ScopeId,
  scopes: ScopeResolutionIndexes,
  options: ResolveCompoundReceiverOptions,
): MethodResultLookup | undefined {
  const lookup = options.inferBoundMethodResults;
  if (!lookup || isClassConstant) return undefined;
  if (expression.endsWith(')')) return lookup;
  const binding = findReceiverTypeBinding(scope, expression, scopes, {
    position: options.lookupPosition,
  });
  if (!binding || binding.declaredSpelling !== undefined) return undefined;
  if (binding.source === 'self')
    return options.receiverBindingIsInstance?.(binding) ? lookup : undefined;
  return binding.source === 'parameter-annotation' ||
    binding.source === 'annotation' ||
    binding.source === 'constructor-inferred'
    ? lookup
    : undefined;
}

/** True when `startScope` sits under a Class scope with no Function
 *  scope in between — a field-initializer or instance-initializer
 *  context, the only place a literal `this` chain head may be seeded
 *  from the lexically enclosing class. Function bodies are excluded
 *  on purpose: a Function scope carrying no `this` typeBinding means
 *  the language deliberately left `this` unbound there. */
function isInitializerContext(startScope: ScopeId, scopes: ScopeResolutionIndexes): boolean {
  let currentId: ScopeId | null = startScope;
  const visited = new Set<ScopeId>();
  while (currentId !== null) {
    if (visited.has(currentId)) return false;
    visited.add(currentId);
    const scope = scopes.scopeTree.getScope(currentId);
    if (scope === undefined) return false;
    if (scope.kind === 'Class') return true;
    if (scope.kind === 'Function') return false;
    currentId = scope.parent;
  }
  return false;
}

/** Max peel iterations for `stripCastWrappers`. Real cast nesting —
 *  including decompiler output like `((Target)((Object)expr))` —
 *  is a handful of levels, and each cast level costs at most two
 *  peels (a redundant-paren unwrap plus the cast group itself), so
 *  16 covers 8-level nesting with headroom. Each peel rescans the
 *  working text for its matching close paren, so pathological input
 *  like `((((…))))` would otherwise cost O(N²); the cap bounds it at
 *  O(N · MAX_CAST_PEEL). Exceeding the cap bails with the not-a-cast
 *  outcome and the ORIGINAL text — all-or-nothing, never a
 *  partially-peeled result. */
const MAX_CAST_PEEL = 16;

/**
 * Peel C-style cast layers off a receiver-position expression:
 * `((Target)((Other)expr))` → `workingText` `expr`, `castType`
 * `Target`. Pure text scan — no scope or index access — consumed by
 * `resolveCompoundReceiverClass` when a language opts in via
 * `stripReceiverCastExpressions`. Track the outermost meaningful cast
 * type: the cast narrows the receiver's declared type, so the caller
 * resolves the CAST type, not the underlying expression's type.
 *
 * Each peeled paren group with a non-empty trailing expression (a
 * cast candidate) is classified three ways:
 *   (a) simple identifier (`SIMPLE_CAST_TYPE_RE`) → cast type
 *       captured (outermost capture wins; later simple groups are
 *       noise casts, as in decompiler output like
 *       `((Target)((Object)expr))`);
 *   (b) type-shaped but unparseable here — dotted / generic / array
 *       (`UNPARSEABLE_CAST_TYPE_RE`) → this IS a cast, but its type
 *       cannot be looked up: report `unresolvableCast: true` so the
 *       caller resolves nothing rather than falling through to the
 *       pre-cast expression's own declared type (the pre-#2353 safe
 *       no-op for these shapes);
 *   (c) anything else → not a cast: stop scanning and return the
 *       text peeled so far for the normal resolver.
 * A paren group with an EMPTY remainder is never a cast candidate —
 * `((…))` / `(foo)` is a redundant-paren unwrap: unwrap and re-scan
 * without capturing anything.
 *
 * Known limitation: the paren scan is not string-literal-aware — a
 * `)` inside a quoted call argument (e.g. `((T)f(")")).g`) mis-scans
 * the group boundary. Such shapes classify as not-a-cast and fall
 * through safely to the normal resolver.
 */
export function stripCastWrappers(text: string): {
  workingText: string;
  castType: string | undefined;
  unresolvableCast: boolean;
} {
  let castType: string | undefined;
  let workingText = text;
  let peels = 0;
  while (true) {
    if (!workingText.startsWith('(')) break;
    peels++;
    if (peels > MAX_CAST_PEEL) {
      return { workingText: text, castType: undefined, unresolvableCast: false };
    }
    let d = 1;
    let closeIdx = -1;
    for (let i = 1; i < workingText.length; i++) {
      if (workingText[i] === '(') d++;
      else if (workingText[i] === ')') {
        d--;
        if (d === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    if (closeIdx === -1) break;
    const insideParens = workingText.slice(1, closeIdx).trim();
    const remainder = workingText.slice(closeIdx + 1).trim();
    // Empty remainder: redundant outer parens — `((…))`, or a plain
    // parenthesized expression like `(foo)`. Unwrap and re-scan.
    // Never a cast candidate: a cast needs a trailing expression, so
    // nothing is captured from this group.
    if (remainder.length === 0) {
      workingText = insideParens;
      continue;
    }
    // A cast operand starts with `(`, an identifier, or `this`. Any
    // other remainder shape (e.g. `.member` access on the paren
    // group) means this group is not a cast — leave the text for the
    // normal resolver.
    if (!remainder.startsWith('(') && !/^[a-zA-Z_]/.test(remainder)) break;
    if (SIMPLE_CAST_TYPE_RE.test(insideParens)) {
      // (a) Resolvable cast type — capture the FIRST (outermost) one.
      if (castType === undefined) castType = insideParens;
    } else if (UNPARSEABLE_CAST_TYPE_RE.test(insideParens)) {
      // (b) Type-shaped but unparseable cast. Once a simple cast type
      // has been captured, later unparseable groups are noise casts
      // and the captured type wins; otherwise report the whole
      // expression as an unresolvable cast so the caller bails out.
      if (castType === undefined) {
        return { workingText, castType: undefined, unresolvableCast: true };
      }
    } else {
      // (c) Not a cast.
      break;
    }
    workingText = remainder;
  }
  return { workingText, castType, unresolvableCast: false };
}

/** Type arguments of a shallow `Map<K,V>` / `ReadonlyMap<K,V>` (depth-aware). */
function extractShallowMapTypeArgByIndex(mapText: string, wantIndex: number): string | undefined {
  const t = mapText.trim();
  const m = /^(?:ReadonlyMap|Map)\s*</.exec(t);
  if (m === null || m.index !== 0) return undefined;
  const openIdx = m[0].length - 1;
  if (t[openIdx] !== '<') return undefined;
  let depth = 1;
  const args: string[] = [];
  let segStart = openIdx + 1;
  for (let i = openIdx + 1; i < t.length; i++) {
    const ch = t[i];
    if (ch === '<') depth++;
    else if (ch === '>') {
      depth--;
      if (depth === 0) {
        const tail = t.slice(segStart, i).trim();
        if (tail.length > 0) args.push(tail);
        break;
      }
    } else if (ch === ',' && depth === 1) {
      args.push(t.slice(segStart, i).trim());
      segStart = i + 1;
    }
  }
  const picked = args[wantIndex]?.trim();
  return picked !== undefined && picked.length > 0 ? picked : undefined;
}

function unwrapMapValueToClass(
  memberType: TypeRef,
  scopes: ScopeResolutionIndexes,
  onNameFallback?: () => void,
): SymbolDefinition | undefined {
  const v = extractShallowMapTypeArgByIndex(memberType.rawName, 1);
  if (v === undefined) return undefined;
  return findClassBindingInScope(memberType.declaredAtScope, v, scopes, undefined, {
    position: memberType.lookupPosition,
    purpose: memberType.lookupPurpose ?? 'type',
    onNameFallback,
  });
}

/**
 * Walk `objExpr` as a field chain (`this.repos`) and return the `V`
 * type name from a terminal `Map<K,V>` field binding — used when
 * resolving `.values()` without a parsed stdlib return type.
 */
function resolveMapValueTypeNameFromPrefix(
  objExpr: string,
  inScope: ScopeId,
  scopes: ScopeResolutionIndexes,
  index: WorkspaceResolutionIndex,
  options: ResolveCompoundReceiverOptions,
): string | undefined {
  const parts = splitChainAtTopLevel(objExpr);
  const head = parts[0];
  if (head === undefined) return undefined;
  const headMemberName = stripCallParens(head);
  const headType = findReceiverTypeBinding(inScope, headMemberName, scopes, {
    position: options.lookupPosition,
  });
  let currentClass: SymbolDefinition | undefined = headType
    ? findClassBindingInScope(headType.declaredAtScope, headType.rawName, scopes, undefined, {
        onNameFallback: options.onNameFallback,
        position: headType.lookupPosition,
        purpose: headType.lookupPurpose ?? 'type',
      })
    : findClassBindingInScope(inScope, headMemberName, scopes, undefined, {
        onNameFallback: options.onNameFallback,
        position: options.lookupPosition,
        purpose: 'value',
      });
  if (
    currentClass === undefined &&
    headType !== undefined &&
    !headType.rawName.includes('.') &&
    !headType.rawName.includes('(')
  ) {
    currentClass = resolveCompoundReceiverClass(
      `${headType.rawName}()`,
      inScope,
      scopes,
      index,
      options,
      1,
    );
  }
  let lastMemberType: TypeRef | undefined;
  for (let i = 1; i < parts.length && currentClass !== undefined; i++) {
    const segment = parts[i];
    if (segment === undefined) break;
    const memberName = stripCallParens(segment);
    const memberType = memberResult(currentClass, memberName, scopes, index, options, {
      invoked: segment.includes('('),
    });
    if (!memberType) return undefined;
    if (isMethodResultOwner(memberType)) {
      currentClass = memberType;
      lastMemberType = undefined;
      continue;
    }
    lastMemberType = memberType;
    currentClass =
      findClassBindingInScope(memberType.declaredAtScope, memberType.rawName, scopes, undefined, {
        onNameFallback: options.onNameFallback,
        position: memberType.lookupPosition,
        purpose: memberType.lookupPurpose ?? 'type',
      }) ?? unwrapMapValueToClass(memberType, scopes, options.onNameFallback);
  }
  if (lastMemberType === undefined) return undefined;
  return extractShallowMapTypeArgByIndex(lastMemberType.rawName, 1);
}
