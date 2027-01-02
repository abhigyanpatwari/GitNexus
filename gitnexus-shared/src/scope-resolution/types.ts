/**
 * Scope-resolution type definitions — RFC §2 data model (authoritative source).
 *
 * See: https://www.notion.so/346dc50b6ed281cfaacbe480bf231d50
 *
 * Anti-drift rule: every type, interface, and enum defined here is the single
 * source of truth. Later code that references these names must import them
 * from `gitnexus-shared`; it must not re-define them locally.
 *
 * Lifecycle contract (RFC §2.8): scopes are **constructed during extraction,
 * linked during finalize, immutable after finalize**. All fields are
 * `readonly` at the type level; `Object.freeze` is applied at runtime in dev
 * builds.
 *
 * Two structures are populated after freeze:
 *   1. `ReferenceIndex` — by resolution, before emission.
 *   2. `ScopeResolutionIndexes.bindingAugmentations` — the dedicated
 *      append-only post-finalize binding channel (e.g. C# same-namespace
 *      cross-file fanout). The companion `indexes.bindings` is the
 *      finalize-output channel and is deep-frozen by `materializeBindings`;
 *      walkers consult both via `lookupBindingsAt`. See `ScopeResolver`
 *      Invariant I8 for the full lifecycle contract.
 */

import type { NodeLabel } from '../graph/types.js';
import type { SymbolDefinition, TypeParameter } from './symbol-definition.js';
// Type-only, so the `reference-site.ts` → `types.ts` import cycle is erased
// at compile time.
import type { CallForm } from './reference-site.js';

// ─── §2.1 Type aliases ──────────────────────────────────────────────────────

/** Stable per-(file, range, kind) scope identifier; interned for identity-fast equality. */
export type ScopeId = string;

/** Stable symbol-definition identifier (graph nodeId). */
export type DefId = string;

/**
 * Kinds of lexical scope a `Scope` node can represent.
 *
 * `Object` is a hoist boundary ONLY: an object/record literal body
 * (TS/JS `{...}`, Kotlin anonymous `object {...}`). Members are
 * reachable via property access, never as bare identifiers, so
 * scope-chain walkers (`scope/walkers.ts`) must skip an `Object`
 * scope's own bindings while still traversing past it to the parent
 * (#2545/#2551) -- unlike `Block`, where a nested closure legitimately
 * DOES see a sibling `let`/`const` from an enclosing `if`/`for`/`while`,
 * a nested closure inside an object literal must NOT see a sibling
 * property's name as a free identifier.
 */
export type ScopeKind =
  | 'Module' // file root
  | 'Namespace' // C++ namespace, C# namespace, Kotlin package-object, Rust mod
  | 'Class' // class/struct/trait/interface body
  | 'Function' // function/method/closure/lambda body
  | 'Block' // { ... }, if-body, for-body, with-body, match arms
  | 'Expression' // comprehensions, for-init, pattern bindings, lambda param lists
  | 'Object'; // object/record literal body -- see doc comment above

// ─── Range + Capture (parser-agnostic) ──────────────────────────────────────

/** Source-text range. 1-based `startLine`/`endLine`; 0-based `startCol`/`endCol`. */
export interface Range {
  readonly startLine: number;
  readonly startCol: number;
  readonly endLine: number;
  readonly endCol: number;
}

/**
 * Tagged capture emitted by a LanguageProvider's `emitScopeCaptures` hook.
 *
 * Parser-agnostic: tree-sitter queries and COBOL's regex tagger both produce
 * `Capture[]`. The central `ScopeExtractor` consumes captures without
 * knowing which parser produced them.
 */
export interface Capture {
  /** Capture name, including leading `@` (e.g., `'@scope.module'`, `'@declaration.class'`). */
  readonly name: string;
  readonly range: Range;
  /** The captured source text. */
  readonly text: string;
  /** Provider facts attached to the declaration this capture anchors. */
  readonly declaration?: Pick<
    SymbolDefinition,
    'untypedReturnKind' | 'returnType' | 'restrictedVisibility' | 'qualifiedName'
  >;
}

/**
 * A grouping of `Capture`s that came from a single query match (e.g., one
 * `@import.statement` match carries `@import.source`, `@import.name`,
 * `@import.alias?` as child captures). Keyed by capture name for O(1)
 * child access.
 */
export type CaptureMatch = Readonly<Record<string, Capture>>;

// ─── Hook input/output types (RFC §5.2) ─────────────────────────────────────

/**
 * Provider-interpreted raw import, consumed by finalize (Phase 2) to produce
 * linked `ImportEdge[]`. The provider's `interpretImport` hook turns a
 * `CaptureMatch` for an `@import.statement` into one of these; the central
 * finalize algorithm resolves `targetRaw` to a concrete file via
 * `resolveImportTarget` and materializes the final `ImportEdge`.
 *
 * Discriminated union — each variant carries only the fields that make sense
 * for its kind. Invalid shapes (e.g., a `namespace` import with an alias-like
 * `importedName` mismatch) are compile errors, not latent bugs. `'wildcard-
 * expanded'` is deliberately NOT a variant: that kind is finalize output only,
 * produced when `expandsWildcardTo` materializes a wildcard against target
 * exports — a provider must never emit it at parse time.
 */
export type ParsedImport = ParsedImportSyntax & {
  /** The directive is visible throughout its declaring compilation. */
  readonly global?: boolean;
  /** Lexical location retained by extraction, independently of execution timing.
   * Absent for legacy or synthesized imports. Binding semantics remain opt-in
   * through FinalizeHooks.importsBindAtLexicalScope. */
  readonly declaredAtScope?: ScopeId;
  readonly atRange?: Range;
  /** Per-import lexical binding override; useful when a provider also has file-wide dependencies. */
  readonly bindsAtLexicalScope?: boolean;
  /** An export dependency publishes names without importing them locally. */
  readonly exportsOnly?: boolean;
  /** The exported value is initialized from this import but has its own binding. */
  readonly createsExportBinding?: true;
  /** Provider-defined module boundary for names published by this import. */
  readonly restrictedVisibility?: string;
  /** Ordered namespace filters retained from the source declaration. */
  readonly nameFilters?: readonly {
    readonly kind: 'show' | 'hide';
    readonly names: readonly string[];
  }[];
};

type ParsedImportSyntax =
  /**
   * Per-name import without rename.
   *
   * Examples:
   *   - Python `from foo import X`   → `{ kind: 'named', localName: 'X', importedName: 'X', targetRaw: 'foo' }`
   *   - TS `import { X } from './foo'` → `{ kind: 'named', localName: 'X', importedName: 'X', targetRaw: './foo' }`
   *   - Java `import foo.bar.X`       → `{ kind: 'named', localName: 'X', importedName: 'X', targetRaw: 'foo.bar' }`
   */
  | {
      readonly kind: 'named';
      readonly localName: string;
      readonly importedName: string;
      readonly targetRaw: string;
      /** Provider-specific imported symbol category when module and symbol
       * namespaces have distinct resolution rules (for example PHP).
       *
       * **Not** the same fact as {@link ParsedImport.typeOnly} — see the note
       * on `typeOnly` below, which is documented on this variant. */
      readonly importedSymbolKind?: 'type' | 'function' | 'const';
      /**
       * Is this import ERASED before the module ever runs?
       *
       * TypeScript `import type { X } from './m'` and `import { type X }` are
       * deleted by `tsc`: no `require`/`import` for `./m` survives in the
       * emitted JavaScript, so the pair cannot force a module-INITIALIZATION
       * order and cannot participate in an init cycle. That is the one thing
       * `check --cycles` exists to find, so the fact has to survive from the
       * syntax down to the emitted `IMPORTS` edge — see `ImportEdge.typeOnly`
       * and `graph-bridge/imports-to-edges.ts`.
       *
       * **Distinct from `importedSymbolKind: 'type'`, which is NOT a substitute.**
       * That field is a resolution-NAMESPACE category (PHP's `use function` /
       * `use const` split), it exists only on this variant, and it says "the
       * thing imported is a type". A symbol being a type says nothing about
       * whether the import STATEMENT is erased, and PHP erases nothing at all.
       * This field is about the statement's runtime existence, not the symbol's
       * category.
       *
       * Set only by providers whose syntax marks it. Absent everywhere else,
       * which reads as "not erased" — the fail-safe direction, since it only
       * makes `check --cycles` over-report.
       *
       * That fail-safe matters more than it first looks, because an explicit
       * `type` is a SUFFICIENT signal of erasure and not a necessary one. With
       * neither `verbatimModuleSyntax` nor `importsNotUsedAsValues: preserve`
       * set — this repo sets neither — `tsc` also elides a plain
       * `import { SomeInterface }` whose bindings are every one of them used in
       * type position. Those statements are erased at run time and carry no
       * marker, so they stay tagged as initializing and `check --cycles` can
       * still report a cycle that cannot exist. Closing that gap needs
       * whole-program binding USE information, not import syntax, which is why
       * this field stops at what the syntax states.
       */
      readonly typeOnly?: boolean;
      /**
       * Was this import written inside a function body — so that it runs only
       * when something CALLS that function, never while the module itself is
       * initializing?
       *
       * Python's `def f(): from x import Y` and a CommonJS
       * `function f() { const { Y } = require('./x'); }` are the spellings.
       * Both are syntactically ordinary imports — no `kind` tells them apart
       * from a top-level one, and nothing about the target does either. Only
       * their POSITION defers them.
       *
       * Not every language's imports are like that, and the rule is wrong for
       * the ones that are not: Rust's `use` and C/C++'s `#include` are legal
       * in a function body and are deferred by NOTHING, because neither is an
       * executed statement. Those providers opt out — see
       * `LanguageProvider.importsExecuteWhereWritten`, below.
       *
       * **Why this cannot be re-derived downstream — the whole reason the
       * field exists.** The natural place to decide it looks like the graph
       * bridge, by walking the scope the finalized edges hang off; that is
       * exactly what `graph-bridge/imports-to-edges.ts` once attempted, and it
       * is dead code by construction. Default finalize still publishes each
       * file's edges under `file.moduleScope`, so a bridge walk that starts
       * there answers `false` for every import. Resolvers that opt into
       * `importsBindAtLexicalScope` instead key the edge by
       * `parsed.declaredAtScope` when extraction placed the statement (Rust
       * `use` in a function body is the example). Even then the *execution*
       * question — does this import run at module init? — is not the same as
       * the lexical key, and `FinalizeFile.parsedImports` is still a flat
       * per-file list. The extractor is the last stage that still knows
       * where the statement sat (`scope-extractor.ts`, Pass 3), so it marks the
       * fact here and it rides the edge from there — see
       * {@link ImportEdge.runsOnlyWhenCalled}.
       *
       * Consumed by `check --cycles`, which asks "can these modules be
       * initialized in any order?". A deferred import carries no
       * initialization order, and deferring one is the standard way to BREAK
       * an init cycle, so counting it reports the fix as the bug.
       *
       * Set by the central extractor for every language, not by providers —
       * except that a provider may declare that its imports do not execute
       * where they are written (`LanguageProvider.importsExecuteWhereWritten:
       * false`) and be skipped entirely. C, C++, Rust and COBOL do. A `#include`
       * or a `use` inside a function body is not deferred: the header is
       * spliced and the path alias is resolved before anything runs, so the
       * pair really is a dependency and the cycle it can form is real.
       *
       * Absent reads as "runs at initialization" — the fail-safe direction,
       * since it only makes `check --cycles` over-report.
       */
      readonly runsOnlyWhenCalled?: boolean;
      /**
       * Set by providers when `targetRaw` already names the imported symbol
       * rather than only its containing module. Consumers that compose
       * `<local>.<member>` paths can then use `targetRaw.<member>` instead of
       * duplicating `importedName`.
       */
      readonly targetIncludesImportedName?: boolean;
      /**
       * Set by providers whose import syntax *also* republishes the name from
       * the importing module, so a third file can import it from there.
       *
       * Python has no dedicated re-export form: a module-level
       * `from pkg.impl import X` binds `X` locally **and** publishes it as
       * `pkg.X`, which is the standard way a package `__init__.py` declares
       * its public surface. Languages with an explicit form (TS `export … from`,
       * Rust `pub use`) emit `kind: 'reexport'` instead and leave this unset.
       *
       * **The flag must track actual republication, not syntax.** Only a
       * module-level statement publishes: the same `from m import X` inside a
       * `def` or `class` body binds locally and puts nothing in the module
       * namespace, so flagging it fabricates a re-export of a name no importer
       * can reach. `if` / `try` / `for` / `with` do not suppress it — Python
       * has no block scope. A provider that cannot tell these apart at
       * interpret time must carry the fact down from its capture emitter,
       * where the syntax node is still available.
       *
       * **Why not `kind: 'reexport'`.** Not because that form drops the local
       * binding — `materializeBindings` creates a module-scope `BindingRef`
       * for every linked edge, re-export included. It is that `reexport`
       * changes what the binding *is*: `origin` flips to `'reexport'`, which
       * carries different evidence weight and `ORIGIN_PRIORITY`, and it
       * misreports the parse-time syntax Python actually wrote. A flag adds
       * the export-surface fact without restating the import as something the
       * source does not say.
       *
       * Consumed by `buildReexportClosures` (`finalize-algorithm.ts`), which
       * also documents how ambiguous duplicates of one published name are
       * handled — the precedence rules that hold for an explicit re-export do
       * not carry over.
       */
      readonly reexportsName?: boolean;
    }
  /**
   * Per-name import with rename.
   *
   * Examples:
   *   - Python `from foo import X as Y`   → `{ kind: 'alias', localName: 'Y', importedName: 'X', alias: 'Y', targetRaw: 'foo' }`
   *   - TS `import { X as Y } from './foo'` → `{ kind: 'alias', localName: 'Y', importedName: 'X', alias: 'Y', targetRaw: './foo' }`
   */
  | {
      readonly kind: 'alias';
      readonly localName: string;
      readonly importedName: string;
      readonly alias: string;
      readonly targetRaw: string;
      /** See the same field on the `named` variant. */
      readonly importedSymbolKind?: 'type' | 'function' | 'const';
      /** See the same field on the `named` variant — including why it is not
       *  interchangeable with `importedSymbolKind`. Reaches this variant from
       *  `import type D from './m'` and `import { type X as Y } from './m'`. */
      readonly typeOnly?: boolean;
      /** See the same field on the `named` variant. Reaches this variant from
       *  Python's `def f(): from x import Y as Z` and a CommonJS
       *  `function f() { const { Y: Z } = require('./x'); }`. */
      readonly runsOnlyWhenCalled?: boolean;
      /** See the same field on the `named` variant. */
      readonly targetIncludesImportedName?: boolean;
      /** See the same field on the `named` variant. */
      readonly reexportsName?: boolean;
    }
  /**
   * Qualified module handle, with or without rename. `importedName` is the
   * module being aliased; `localName` is the scope-visible handle (often the
   * same unless renamed).
   *
   * Examples:
   *   - Python `import numpy`            → `{ kind: 'namespace', localName: 'numpy', importedName: 'numpy', targetRaw: 'numpy' }`
   *   - Python `import numpy as np`      → `{ kind: 'namespace', localName: 'np',    importedName: 'numpy', targetRaw: 'numpy' }`
   *   - TS `import * as np from 'numpy'` → `{ kind: 'namespace', localName: 'np',    importedName: 'numpy', targetRaw: 'numpy' }`
   *   - Go `import foo "pkg/bar"`        → `{ kind: 'namespace', localName: 'foo',   importedName: 'bar',   targetRaw: 'pkg/bar' }`
   */
  | {
      readonly kind: 'namespace';
      /** The source omitted a local alias; the imported module declares its binding name. */
      readonly implicitLocalName?: boolean;
      /** An explicit alias binds the imported module, even when it matches the path's root. */
      readonly explicitAlias?: boolean;
      /** Scope-visible handle (e.g. `np` in `import numpy as np`; `numpy` when unaliased). */
      readonly localName: string;
      /** Module being aliased (e.g. `numpy` in `import numpy as np`). */
      readonly importedName: string;
      readonly targetRaw: string;
      /** See the same field on the `named` variant. Reaches this variant from
       *  TypeScript `import type * as N from './m'`. */
      readonly typeOnly?: boolean;
      /** See the same field on the `named` variant. Reaches this variant from
       *  Python's `def f(): import numpy as np`. */
      readonly runsOnlyWhenCalled?: boolean;
    }
  /**
   * Syntactically-detectable parse-time re-export. Finalize may still produce
   * `ImportEdge { kind: 'reexport', transitiveVia }` when flattening chains;
   * this variant preserves the *parse-time* signal so finalize doesn't have
   * to re-derive it from scratch.
   *
   * Examples:
   *   - TS `export { X } from './y'`       → `{ kind: 'reexport', localName: 'X', importedName: 'X', targetRaw: './y' }`
   *   - TS `export { X as Y } from './y'`  → `{ kind: 'reexport', localName: 'Y', importedName: 'X', alias: 'Y', targetRaw: './y' }`
   *   - Rust `pub use foo::bar`            → `{ kind: 'reexport', localName: 'bar', importedName: 'bar', targetRaw: 'foo' }`
   */
  | {
      readonly kind: 'reexport';
      /** Name as re-exported in the current module. */
      readonly localName: string;
      /** Name in the source module. */
      readonly importedName: string;
      readonly targetRaw: string;
      /** Set when the re-export renames the symbol (e.g. `export { X as Y } from './y'`). */
      readonly alias?: string;
      /** See the same field on the `named` variant. Reaches this variant from
       *  TypeScript `export type { X } from './y'` and `export { type X } from './y'`. */
      readonly typeOnly?: boolean;
      /** See the same field on the `named` variant. NO spelling reaches this
       *  variant today: the two providers that emit `reexport` are TypeScript
       *  / JavaScript, whose `export … from` is a module-top-level-only
       *  declaration, and Rust, whose `pub use` is a compile-time path alias
       *  that its provider exempts from the position rule outright
       *  (`LanguageProvider.importsExecuteWhereWritten`). Kept because the
       *  extractor sets the field with no `switch` on `kind`, so a re-export
       *  form that IS an executed statement would be tagged the moment one
       *  appears — not because anything sets it now. */
      readonly runsOnlyWhenCalled?: boolean;
    }
  /**
   * Wildcard import — brings every exported name from the target module into
   * the importing scope. The finalize algorithm expands this into one
   * `BindingRef` per exported name via the provider's `expandsWildcardTo`
   * hook, producing the finalize-only `ImportEdge` kind `'wildcard-expanded'`.
   *
   * Examples:
   *   - Python `from foo import *`   → `{ kind: 'wildcard', targetRaw: 'foo' }`
   *   - JS `export * from './foo'`   → `{ kind: 'wildcard', targetRaw: './foo' }`
   *   - Rust `pub use foo::*`         → `{ kind: 'wildcard', targetRaw: 'foo' }`
   *
   */
  | {
      readonly kind: 'wildcard';
      readonly targetRaw: string;
      /** False when this statement imports names without publishing them from
       * its file. Absent preserves the historical re-exporting wildcard. */
      readonly reexportsName?: boolean;
      /** The wildcard publishes types without creating a runtime dependency. */
      readonly typeOnly?: boolean;
      /** See the same field on the `named` variant. Ruby's `def f; require './m'; end` is
       *  a wildcard (everything in the required file becomes visible) and IS
       *  deferred. Python cannot reach it: `from x import *` inside a `def` is
       *  a SyntaxError. Rust's fn-local `use foo::*` is legal but not
       *  deferred — `use` does not execute
       *  (`LanguageProvider.importsExecuteWhereWritten`). */
      readonly runsOnlyWhenCalled?: boolean;
      /**
       * C/C++ `#include <…>` (true) versus `#include "…"`.
       * Angle includes resolve only on header search paths. Quoted includes
       * may still use the including file's directory and the basename index.
       */
      readonly isSystem?: boolean;
    }
  /**
   * Runtime-computed target — the import path is not a static literal at
   * parse time. Providers SHOULD emit the unresolvable expression's source
   * text as `targetRaw` to aid diagnostics; `null` only when no string form
   * exists.
   *
   * Examples:
   *   - JS `await import(expr)`                          → `{ kind: 'dynamic-unresolved', localName: '', targetRaw: 'expr' }`
   *   - Python `importlib.import_module(f'pkg.{name}')`  → `{ kind: 'dynamic-unresolved', localName: '', targetRaw: "f'pkg.{name}'" }`
   */
  | {
      readonly kind: 'dynamic-unresolved';
      readonly localName: string;
      /** Source text of the unresolved expression when available; `null` otherwise. */
      readonly targetRaw: string | null;
      /** See the same field on the `named` variant. Set by position like every
       *  other variant; this kind links no target, so nothing reads it here. */
      readonly runsOnlyWhenCalled?: boolean;
    }
  /**
   * Lazy / dynamic import whose target IS a static string literal at parse
   * time, so it can be linked to a concrete `targetFile`. No local name
   * binding is materialized — `import('./m')` returns `Promise<Module>` and
   * any consumer-visible names appear via subsequent `.then(({ X }) => …)`
   * destructuring, which is outside the static-import surface. The edge
   * exists for module-reachability and impact analysis (so editing `./m`
   * still flags the dynamic importer as affected).
   *
   * Providers MUST only emit this kind when `targetRaw` is a literal
   * string they can hand to `resolveImportTarget`; expression arguments
   * stay `dynamic-unresolved`.
   *
   * Examples:
   *   - JS `import('./feature')`                  → `{ kind: 'dynamic-resolved', targetRaw: './feature' }`
   *   - JS `await import('@scope/pkg/sub')`       → `{ kind: 'dynamic-resolved', targetRaw: '@scope/pkg/sub' }`
   */
  | {
      readonly kind: 'dynamic-resolved';
      readonly targetRaw: string;
      /** See the same field on the `named` variant. Redundant on this kind —
       *  `import()` is already deferred wherever it is written — but set
       *  uniformly, because position is decided without consulting `kind`. */
      readonly runsOnlyWhenCalled?: boolean;
    }
  /**
   * Bare-source / side-effect import that introduces no local name binding
   * but still establishes a file-level dependency. Resolves to a concrete
   * `targetFile` via `resolveImportTarget` and produces a file→file
   * `ImportEdge` for module-reachability and impact analysis, with no
   * `BindingRef` materialized.
   *
   * Examples:
   *   - JS / TS `import './polyfill'`        → `{ kind: 'side-effect', targetRaw: './polyfill' }`
   *   - Rust    `use foo::bar as _`          → side-effect (binding hidden under `_`)
   */
  | {
      readonly kind: 'side-effect';
      readonly targetRaw: string;
      /** See the same field on the `named` variant. Reaches this variant from
       *  a bare CommonJS `function f() { require('./polyfill'); }` — the ESM
       *  spelling `import './polyfill'` cannot, being top-level only. */
      readonly runsOnlyWhenCalled?: boolean;
    };

/**
 * Provider-interpreted type binding. The provider's `interpretTypeBinding`
 * hook turns a `CaptureMatch` (e.g., `@type-binding.parameter`) into one of
 * these; the central extractor attaches the resulting `TypeRef` to the
 * appropriate scope's `typeBindings` map.
 */
export interface ParsedTypeBinding {
  /** The name being bound (parameter name, `self`, assignment LHS, …). */
  readonly boundName: string;
  /** The type name AFTER this provider's normalization (`'User'`,
   *  `'models.User'`, …) — see `TypeRef.rawName`. */
  readonly rawTypeName: string;
  /**
   * Optional override for `TypeRef.declaredSpelling`, for a grammar that does
   * not keep the whole written type under `@type-binding.type`.
   *
   * The scope extractor derives the spelling from that capture by default,
   * which is right for every language whose type node spans the annotation.
   * C++ is the exception: `User* repos` parses with the `*` on the DECLARATOR,
   * so the type capture is a bare `User` and the container-ness the index step
   * needs is nowhere in the captures the extractor reads. A provider that can
   * reconstruct it exactly sets it here.
   *
   * Leave undefined otherwise — the extractor's derivation is preferred to a
   * per-language reimplementation of it.
   */
  readonly declaredSpelling?: string;
  readonly source: TypeRef['source'];
  /** The namespace in which the source expression identifies its inferred type. */
  readonly lookupPurpose?: LookupPurpose;
}

/**
 * Cross-file workspace index consumed by finalize-phase hooks
 * (`resolveImportTarget`, `expandsWildcardTo`). Opaque placeholder in Ring 1;
 * concretely typed in Ring 2 SHARED (#915).
 */
export type WorkspaceIndex = unknown;

// `ScopeTree` is exported from `./scope-tree.js` as of Ring 2 SHARED (#912).
// The former opaque placeholder lived here during Ring 1; removed now that
// the concrete type exists. Consumers import from `gitnexus-shared` directly.

/**
 * Minimal scope-lookup contract: map a `ScopeId` back to its `Scope` record.
 *
 * Lives in the data-model layer so both `ScopeTree` (§3.1) and
 * `resolveTypeRef` / `Registry.lookup` (§4) can depend on it without
 * inverting each other. `ScopeTree` is the canonical implementation;
 * tests and future alternative containers may supply their own.
 */
export interface ScopeLookup {
  getScope(id: ScopeId): Scope | undefined;
}

/** Call-site description passed to `arityCompatibility`. */
export interface Callsite {
  /** Number of arguments at the call site, if available. */
  readonly arity?: number;
  /** Explicit argument labels, independent of whether their values are spreads. */
  readonly namedArguments?: readonly string[];
  /** Zero-based source positions of the labels in a mixed positional/named argument list. */
  readonly namedArgumentPositions?: readonly number[];
  /** A callable expression outside the direct argument list binds the final parameter. */
  readonly hasTrailingLambda?: true;
  /** Direct array spreads must bind a variadic parameter. Non-spread calls
   * carry no sidecar. Names and positions retain the source binding evidence. */
  readonly spreadArguments?: {
    readonly count: number;
    readonly firstPositional?: number;
    readonly names?: readonly string[];
  };
  /** Inferred argument types at the call site, one per argument.
   *  An empty string entry means the type was not inferred. */
  readonly argumentTypes?: readonly string[];
}

// ─── §2.4 ImportEdge ────────────────────────────────────────────────────────

/**
 * A cross-file import edge attached to a module/namespace scope.
 *
 * Raw (unlinked) edges are emitted during parse (Phase 1); `targetModuleScope`
 * and `targetDefId` are filled in during finalize (Phase 2) via SCC-aware
 * bounded-fixpoint linking (RFC §3.2).
 */
export interface ImportEdge {
  /** Namespace subset surviving the import path and its collisions. */
  readonly bindingNamespaces?: readonly string[];
  /** Namespaces with competing targets still block an enclosing name. */
  readonly ambiguousNamespaces?: readonly string[];
  readonly nameFilters?: ParsedImport['nameFilters'];
  readonly atRange?: Range;
  /** How this scope sees the imported name (after alias). */
  readonly localName: string;
  /** Namespace-import alias syntax, retained for providers whose unaliased imports bind a path prefix. */
  readonly explicitAlias?: boolean;
  /**
   * Exporting file; `null` when the edge names no single file: a
   * `dynamic-unresolved` import, an import whose target file could not be
   * found (`resolveImportTarget` returned `null`; the edge is also
   * `linkStatus: 'unresolved'`), a grouped namespace statement edge
   * (`groupsFiles`, files from `ImportVisibility.groupTargets`), or the
   * `via` edge of a grouped wildcard (no `groupsFiles`; its files are
   * reached through `ImportVisibility.forEachTarget`). An edge whose file was found but whose name did not link
   * keeps its file.
   */
  readonly targetFile: string | null;
  /** The module object a forwarded namespace denotes. The dependency still names targetFile. */
  readonly namespaceTargetFile?: string;
  /** The name under which the target exports this symbol. */
  readonly targetExportedName: string;
  /** Pre-resolved at finalize: the module scope of the exporting file. */
  readonly targetModuleScope?: ScopeId;
  /** Pre-resolved at finalize: the exported symbol's `DefId`. */
  readonly targetDefId?: DefId;
  readonly kind:
    | 'named'
    | 'alias'
    | 'namespace'
    | 'wildcard-expanded'
    | 'reexport'
    | 'dynamic-unresolved'
    | 'dynamic-resolved'
    | 'side-effect';
  /** Re-export chain, for provenance (e.g., `['./y']` when re-exported via `./y`). */
  readonly transitiveVia?: readonly string[];
  /**
   * The import is erased before the module runs — see `ParsedImport`'s
   * `typeOnly` on the `named` variant for the full note, including why
   * `importedSymbolKind: 'type'` is a different fact and not a substitute.
   *
   * Carried straight from the `ParsedImport` by `makeEdgeDrafts`. The edge is
   * still emitted: a type-only import is a real source-level dependency that
   * `impact` and `trace` must see, and editing the target still breaks the
   * importer's typecheck. What the flag removes is the claim that the pair
   * forces an INITIALIZATION order.
   */
  readonly typeOnly?: boolean;
  /**
   * The import was written inside a function body, so it runs only when that
   * function is called — never during module initialization. See
   * `ParsedImport`'s `runsOnlyWhenCalled` on the `named` variant for the full
   * note, including why the consumer cannot re-derive this from the scope tree
   * and therefore has to be told (`finalize-algorithm.ts:295`).
   *
   * Carried straight from the `ParsedImport` by `makeEdgeDrafts`, for the same
   * reason `typeOnly` is: the edge is where `graph-bridge/imports-to-edges.ts`
   * can still see it. The edge is still emitted either way — a deferred import
   * is a real dependency. What the flag removes is the claim that the pair
   * forces an INITIALIZATION order.
   *
   * Distinct from `kind === 'dynamic-resolved'`, which records the OTHER way an
   * import can be deferred (`import('./m')`). Neither implies the other: a
   * top-level `import()` is deferred with this flag unset, and a function-local
   * `from x import Y` is deferred with an ordinary `named` kind.
   */
  readonly runsOnlyWhenCalled?: boolean;
  /** Set to `'unresolved'` when the SCC fixpoint could not link this edge. */
  readonly linkStatus?: 'unresolved';
  /**
   * The edge is a module import statement stored once for a list of files
   * (an import group, see `import-groups.ts`). It names no single file:
   * `targetFile` is null and `ImportVisibility.groupTargets` returns the
   * files. Ask `importEdgeNamesFiles` / `importEdgeFiles` rather than testing
   * `targetFile` directly.
   */
  readonly groupsFiles?: true;
}

// ─── §2.3 BindingRef ────────────────────────────────────────────────────────

/**
 * A name binding visible at a scope, with provenance.
 *
 * Provenance stays at the visibility layer — a name being visible because it
 * is local vs imported vs wildcard-expanded vs re-exported is a property of
 * the binding itself. This keeps evidence emission and `import-use` reference
 * stamping first-class instead of reconstructing provenance from a side table.
 */
export interface BindingRef {
  readonly availableFrom?: SourcePosition;
  /** Source declaration range, independent of the target definition's identity. */
  readonly declarationRange?: Range;
  readonly def: SymbolDefinition;
  readonly origin: 'local' | 'import' | 'namespace' | 'wildcard' | 'reexport';
  /** Non-null for non-local origins; carries the `ImportEdge` that brought the name into this scope. */
  readonly via?: ImportEdge;
  /**
   * Optional semantic visibility evidence supplied by a language hook.
   * Shared resolution consumes this without inspecting language syntax.
   */
  readonly visibility?: 'static-member-import';
}

// ─── §2.5 TypeRef ───────────────────────────────────────────────────────────

/**
 * A reference to a named type, anchored at its declaration site.
 *
 * Design choice: raw name + declaration-site scope, resolved at lookup time.
 * Pre-resolution would invert the extraction/resolution wall. Deferred thunks
 * add no capability. Structured type systems are months of work per language.
 * This shape keeps V1 tractable while preserving correctness for aliases,
 * re-exports, and nested modules. Generics deferred to V2 via `typeArgs`.
 */
export interface TypeRef {
  /** Declaration that binds this value, independent of its type's lookup anchor. */
  readonly bindingRange?: Range;
  readonly lookupPosition?: SourcePosition;
  readonly lookupPurpose?: LookupPurpose;
  /**
   * The type name AFTER the language's capture-time normalization — NOT
   * necessarily what the source says. Every provider's `interpretTypeBinding`
   * reduces the annotation before it gets here: TypeScript runs
   * `stripGeneric` + `stripArraySuffix` to a FIXED POINT (`User[][]` → `User`),
   * Go's `normalizeGoTypeName` drops `[]` and `map[K]`, C#/Python/Kotlin/Rust
   * strip their single-arg collection wrappers. What survives is the name a
   * class lookup can use (`'User'`, `'models.User'`, `'List'`).
   *
   * A consumer that needs the CONTAINER, not the element, must read
   * `declaredSpelling` — see below.
   */
  readonly rawName: string;
  /**
   * The annotation exactly as written, kept ONLY when `rawName` is not it.
   *
   * `rawName` alone cannot distinguish `repos: User[]` (a container the capture
   * layer already reduced, so the position IS the element) from `grid: Grid`
   * (an ordinary class the source happened to subscript). Both arrive as a bare
   * class name that resolves. An index step reading only `rawName` therefore had
   * no choice but to guess, and guessing "already reduced" typed `grid[0]` as
   * `Grid` — a confidently WRONG owner for the next member.
   *
   * Absent when the provider's normalization was a no-op (nothing was lost, so
   * `rawName` is already the written spelling), and absent for TypeRefs
   * synthesized outside the capture path (a `this` receiver binding, a
   * propagated return type). Consumers must treat absence as "no container
   * evidence" and decline, never as "not a container".
   */
  readonly declaredSpelling?: string;
  /**
   * The binding holds the AWAITED result of the callee `rawName` names
   * (`final x = await fetch()`), not the callee's return value itself. Set by
   * the scope extractor from a `@type-binding.awaited` capture; read by the
   * chain follow, which asks the language what the followed return type
   * yields under `await` (`ScopeResolver.elementTypeOf`, route `await`) and
   * clears the flag once that first step has been taken. Absent (never
   * `false`) for every other binding, so an older ParsedFile reads the same.
   */
  readonly awaited?: true;
  /**
   * The binding names the class of the RECEIVER a member is called on, not a
   * fixed class (PEP 673 `-> Self`). `rawName` names the declaring class, the
   * answer when no receiver is known; a lookup through a subclass receiver
   * answers that subclass. Set by the scope extractor from a
   * `@type-binding.receiver-relative` capture. Absent (never `false`) otherwise.
   */
  readonly receiverRelative?: true;
  /** Anchor for resolving `rawName` — the scope where the annotation/inference was written. */
  readonly declaredAtScope: ScopeId;
  readonly source:
    | 'annotation'
    | 'parameter-annotation'
    | 'return-annotation'
    | 'self'
    | 'decorator-unknown'
    | 'assignment-inferred'
    | 'constructor-inferred'
    | 'receiver-propagated';
  /** Reserved for V2+: generic type arguments (`List<User>` → `[TypeRef('User')]`). V1 ignores. */
  readonly typeArgs?: readonly TypeRef[];
}

/**
 * A declaration that owns a name only over a span of its scope (#4483).
 *
 * `Scope.typeBindings` keeps one fact per name, and a parameter annotation
 * outranks an inferred local, so `func f(_ l: Address) { let l = User(); l.save() }`
 * typed `l.save()` as `Address.save`. Where the language puts the local in the
 * parameter's own scope (no body or block scope), the parameter stays the
 * name's fact in `typeBindings` and each later declaration is kept here instead,
 * with the span of source in which it owns the name. A declaration the provider
 * confines to a block that is not a scope (`@type-binding.extent`) is kept here
 * too, so it never types the name outside its block. A lookup at a position
 * inside a span reads the takeover's type; anywhere else, and for a lookup with
 * no position, the scope's fact.
 */
export interface TypeBindingTakeover {
  /** First position at which the declaration owns the name: the end of its own
   *  declaration (its anchor, which a provider ends where the name becomes
   *  bound, as a loop header), so its initializer still reads the parameter.
   *  A span that resumes after a branch joins starts at the end of the
   *  branch. */
  readonly from: SourcePosition;
  /** First position at which it no longer owns the name: the end of the block
   *  that declares it, which is exclusive (just past the block). Absent when it
   *  owns the name to the end of the scope. */
  readonly until?: SourcePosition;
  /** The declaration's anchor (the `bindingRange` of its fact), kept even when
   *  `type` is cleared so a later inference can find the declaration again. */
  readonly declaration: Range;
  /** The declaration's own type fact. Absent when the declaration is known to
   *  hold a value whose type could not be established: the name then has no
   *  fact in this span, rather than the parameter's. */
  readonly type?: TypeRef;
}

// ─── §2.2 Scope ─────────────────────────────────────────────────────────────

export interface SourcePosition {
  readonly startLine: number;
  readonly startCol: number;
}

export type LookupPurpose = 'value' | 'type';

/** Provider-owned name ownership; a claim does not require an indexed target. */
export interface NameClaim {
  readonly name: string;
  /** This lexical binding receives the corresponding invocation argument. */
  readonly isParameter?: true;
  readonly range: Range;
  readonly kind: 'binding' | 'import' | 'blocked';
  /** A write can invalidate the previous value while retaining the same declaration.
   * Only a blocked claim over an existing binding may set this flag. */
  readonly invalidatesValue?: true;
  /** Proven compatible declarations may accumulate their import paths. */
  readonly merge?: boolean;
  /** Hoisted declarations rank before active ordered rebinding at this scope. */
  readonly hoisted?: boolean;
  readonly purpose?: LookupPurpose | 'both';
  readonly availableFrom?: SourcePosition;
  /** Where the declaration is visible when evaluation order differs from
   * source order: alternating start (inclusive) and end (exclusive) positions
   * in source order; a last start without an end stays open. Takes the place
   * of `availableFrom` for lookups that carry a position. */
  readonly availableSpans?: readonly SourcePosition[];
  /** Evaluation rank among this scope's claims of the name. Two claims that
   * both carry a rank are ordered by it; every other pair by `range`. */
  readonly order?: number;
  /** The declaration can never be what a call expression of this name
   * invokes: the language resolves callees in a namespace it is not part of.
   * A lookup made for a callee (`NameLookupOptions.callee`) does not see it. */
  readonly neverCallee?: boolean;
  /** Set on a `blocked` claim when two or more bindings of the name compete
   * and the provider declined to pick a winner. Marks a barrier, not a missing
   * binding or proof that a target exists: a call it blocks may have had one,
   * so results it touches are a lower bound. */
  readonly competing?: boolean;
  /** With `competing`: the source-side names the competing imports bind, when
   * they differ from the local spelling (`from m import f as g` binds `g` to
   * `f`). A dropped call is attributed to these as well as to the local name,
   * so a query on `f` sees the lost caller. */
  readonly competingTargets?: readonly string[];
  readonly inactive?: 'blocked' | 'outer' | 'module';
  readonly redirect?: 'module' | 'enclosing-function';
}

export interface ScopeLookupPolicy {
  /** False when bare names cannot refer to members of an implicit receiver. */
  readonly allowImplicitReceiver?: boolean;
  /** All lexical declarations have claims; inferred assignments alone do not declare names. */
  readonly nameClaimsComplete?: boolean;
  /** Type parameters declared here leave the value namespace untouched. */
  readonly typeParametersAreTypeOnly?: boolean;
  /** Reference scopes already identify the evaluating environment; do not infer
   * a nested caller from physical source containment. */
  readonly callerScopeIsAuthoritative?: boolean;
  /** Exact lexical self names retained when other bindings are skipped by children. */
  readonly visibleNamesFromChildren?: readonly string[];
  readonly parentScope?: ScopeId;
  /** The scope's locals are not an enclosing lexical environment. */
  readonly skipFromChildren?: boolean;
  /** Child execution is deferred, so source order in parents cannot imply a TDZ. */
  readonly deferParentActivation?: boolean;
  /** Shared construction ranges for receivers proven to denote the same
   * instance within one execution scope. */
  readonly callableReceiverAliases?: Readonly<Record<string, Range>>;
  /** A closure can expose a different assignment on each invocation.
   * Only the matching local access follows the parent's write order. */
  readonly callableMemberInvocation?: Readonly<
    Record<
      string,
      readonly {
        /** Capturing a local copy can change the spelling in the caller. */
        readonly qualifiedName: string;
        readonly at: Range;
        readonly source: Range;
      }[]
    >
  >;
  /** Callable writes in source order, grouped by local binding name. Reads
   *  within an assignment see the prior value. A conditional write invalidates
   *  that value without proving a replacement. Reads inside a deferred scope
   *  follow that scope's own writes. Only an enclosing scope's final write
   *  marked reachesDeferredReads can supply a value across the boundary. */
  readonly callableWrites?: Readonly<
    Record<
      string,
      readonly (Range & {
        readonly reachesDeferredReads?: true;
        /** Repeated invocations that store the same proven value use one source
         * for callable propagation while retaining distinct activation ranges. */
        readonly sameValueAs?: Range;
      })[]
    >
  >;
  /** True when this scope owns its receiver as a class-level (static) reference
   *  to its enclosing class rather than an unbound call-site receiver. */
  readonly ownsClassStaticReceiver?: boolean;
}

export interface NameLookupOptions {
  readonly skipEnclosingClasses?: boolean;
  readonly position?: SourcePosition;
  /** Keep source order across deferred scopes when locating the binding before a write. */
  readonly preservePosition?: boolean;
  readonly purpose?: LookupPurpose;
  /** The name is the callee of a call expression written without a receiver. */
  readonly callee?: boolean;
  /** Locate the lexical declaration for a bare read without inferring its current value. */
  readonly declarationOnly?: boolean;
}

/**
 * The canonical lexical-scope node. Forms the spine of the SemanticModel.
 *
 * ScopeId shape (RFC §2.2): `scope:{filePath}#{startLine}:{startCol}-{endLine}:{endCol}:{kind}`
 * — deterministic, stable across reparses of the same source, interned.
 */
export interface Scope {
  /** Type parameters introduced by this scope, including computed and unnamed signatures. */
  readonly typeParameters?: readonly TypeParameter[];
  readonly nameClaims?: readonly NameClaim[];
  readonly lookupPolicy?: ScopeLookupPolicy;
  readonly id: ScopeId;
  readonly parent: ScopeId | null;
  readonly kind: ScopeKind;
  readonly range: Range;
  readonly filePath: string;

  /** Names visible from this scope. Provenance preserved via `BindingRef.origin`. */
  readonly bindings: ReadonlyMap<string, readonly BindingRef[]>;

  /** Defs structurally owned by this scope (e.g., methods owned by a class body scope). */
  readonly ownedDefs: readonly SymbolDefinition[];

  /** Import edges attached to this scope. Mostly module/namespace scopes, but some
   *  languages allow local imports (Python `def f(): from x import Y`, Rust
   *  fn-local `use`, TS dynamic `import()`). */
  readonly imports: readonly ImportEdge[];

  /** Local type facts visible from this scope (parameter annotations, `self` binding, etc.). */
  readonly typeBindings: ReadonlyMap<string, TypeRef>;

  /** Declarations that own a name only over a span of this scope, ordered by
   *  `from` (see `TypeBindingTakeover`). Absent when no name in this
   *  scope has one. Read through `typeBindingAt`, never directly. */
  readonly typeBindingTakeovers?: ReadonlyMap<string, readonly TypeBindingTakeover[]>;

  /** Lexically bound names that may have no definition or type fact of their
   * own (for example, an untyped function parameter). Consumers use this only
   * as a shadowing barrier; it never resolves a symbol by itself. */
  readonly lexicalNames?: ReadonlySet<string>;

  /** Receiver names this scope BINDS rather than inherits — `this`, `self`, … (#2701).
   *
   *  A receiver walk (`findReceiverTypeBinding`) that reaches such a scope
   *  without finding the name in `typeBindings` stops here and reports the
   *  receiver unresolved, instead of continuing up and borrowing an enclosing
   *  scope's binding. In JavaScript/TypeScript an ordinary `function` binds its
   *  own `this` (ECMA-262 `[[ThisMode]]`) while an arrow inherits one, so
   *  `this.m()` inside a nested `function` must NOT reach the enclosing class.
   *
   *  Left unset by every language whose closures capture the receiver
   *  lexically, which is nearly all of them — the walk is unchanged there.
   *  Populated from `LanguageProvider.scopeOwnsReceivers`. */
  readonly ownsReceivers?: ReadonlySet<string>;
}

// ─── §2.6 Resolution + ResolutionEvidence ───────────────────────────────────

/**
 * One piece of evidence for a `Resolution`. Multiple signals corroborate a
 * single match; their weights compose additively to produce `confidence`.
 *
 * Weights come from `EvidenceWeights` (see `./evidence-weights.ts`).
 */
export interface ResolutionEvidence {
  readonly kind:
    | 'local'
    | 'scope-chain'
    | 'import'
    | 'type-binding'
    | 'owner-match'
    | 'kind-match'
    | 'arity-match'
    | 'global-name'
    | 'global-qualified'
    | 'dynamic-import-unresolved';
  /** Signal weight, sourced from `EvidenceWeights`. Additive; sum capped at 1.0. */
  readonly weight: number;
  /** Optional debug annotation (e.g., `'matched via self: User'`). */
  readonly note?: string;
}

/**
 * A ranked resolution candidate returned by `ClassRegistry.lookup` /
 * `MethodRegistry.lookup` / `FieldRegistry.lookup`. Evidence composes
 * additively; callers read `[0]` for the one-shot answer or inspect the
 * evidence trace for debugging.
 */
export interface Resolution {
  readonly def: SymbolDefinition;
  /** Σ of `evidence[].weight`, capped at 1.0. */
  readonly confidence: number;
  readonly evidence: readonly ResolutionEvidence[];
  /** Optional debug trace: scopes walked to reach `def`. */
  readonly path?: readonly ScopeId[];
}

// ─── §2.7 Reference + ReferenceIndex ────────────────────────────────────────

/**
 * A post-resolution usage fact: some code at `atRange` inside `fromScope`
 * references `toDef` with the given confidence/evidence. Materialized by the
 * resolution phase; emitted as graph edges (`CALLS`/`READS`/`WRITES`/etc.)
 * during the emit phase.
 */
export interface Reference {
  /** Scope owning the graph source; may differ from lexical lookup for a synthesized call. */
  readonly fromScope: ScopeId;
  readonly toDef: DefId;
  /** Location of the reference in source. */
  readonly atRange: Range;
  readonly kind:
    | 'call'
    | 'read'
    | 'write'
    | 'type-reference'
    | 'inherits'
    | 'import-use'
    | 'value-ref'
    | 'macro';
  /**
   * Call form of the site this reference was resolved from, copied verbatim
   * from `ReferenceSite.callForm`; set only when `kind === 'call'`. The
   * emit phase reads it to tell a construction site (`T{…}`, `new T()`,
   * `T { .. }` — form `'constructor'`) apart from an invocation, which in the
   * graph are both `CALLS` edges. Optional and additive: a `Reference` built
   * without it is emitted exactly as before.
   */
  readonly callForm?: CallForm;
  /** Copied from `ReferenceSite.staticGated` for `kind === 'call'`: the site is
   *  in a branch provably unreachable from the indexed source at compile time.
   *  The emit phase writes it to `GraphRelationship.staticGated` as metadata;
   *  see the contract note there. Optional and additive. */
  readonly staticGated?: boolean;
  readonly confidence: number;
  readonly evidence: readonly ResolutionEvidence[];
}

/**
 * Two-way index over `Reference` records, populated during the resolution
 * phase. Scopes stay immutable after finalize; references accumulate here.
 */
export interface ReferenceIndex {
  readonly bySourceScope: ReadonlyMap<ScopeId, readonly Reference[]>;
  readonly byTargetDef: ReadonlyMap<DefId, readonly Reference[]>;
}

// ─── §4.1 LookupParams ──────────────────────────────────────────────────────

/**
 * Opaque placeholder for the per-kind registry passed as the owner-scoped
 * contributor. Typed concretely in Ring 2 SHARED (#917); kept as `unknown`
 * here so Ring 1 can ship without pulling in the registry implementation.
 */
export type RegistryContributor = unknown;

/**
 * Parameters accepted by `Registry.lookup`. Three registries (Class/Method/
 * Field) run the same 7-step algorithm with different parameter tuples; see
 * RFC §4.4 for per-registry specializations.
 */
export interface LookupParams {
  readonly lookupPosition?: SourcePosition;
  readonly lookupPurpose?: LookupPurpose;
  readonly acceptedKinds: readonly NodeLabel[];
  /** Class lookups: false. Method/Field lookups: true. */
  readonly useReceiverTypeBinding: boolean;
  readonly ownerScopedContributor: RegistryContributor | null;
  /** Optional arity hint fed to `provider.arityCompatibility`. */
  readonly arityHint?: number;
  /** Explicit receiver name (e.g., `'user'` in `user.save()`). When present,
   *  the receiver's type binding at the callsite scope is used; otherwise
   *  the enclosing method's implicit `self`/`this` is consulted. See §4.1. */
  readonly explicitReceiver?: { readonly name: string };
}
