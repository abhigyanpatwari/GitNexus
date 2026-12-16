/**
 * Capture-match → semantic-shape interpreters for TypeScript.
 *
 * Two pure functions, both consumed by the central scope extractor:
 *
 *   - `interpretTsImport`      → `ParsedImport`
 *   - `interpretTsTypeBinding` → `ParsedTypeBinding`  (wired in Unit 6)
 *
 * The import matches arrive pre-decomposed by `emitTsScopeCaptures`
 * (one imported name per match, with synthesized
 * `@import.kind/source/name/alias/type-only` markers — see
 * `import-decomposer.ts`).
 * The type-binding matches arrive straight from the raw query captures —
 * each `@type-binding.*` anchor carries `@type-binding.name` +
 * `@type-binding.type`.
 */

import { publishedNamespaceMember } from '../../scope-resolution/scope/published-namespace-member.js';
import type {
  CaptureMatch,
  ParsedImport,
  ParsedTypeBinding,
  ScopeId,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import { canonicalModuleExportName, canonicalTypeScriptName } from './identifiers.js';

/** Shared empty result for the non-type-only path — see `typeOnly` below. */
const NO_TYPE_ONLY: { typeOnly?: true } = Object.freeze({});

// ─── interpretImport ──────────────────────────────────────────────────────

export function interpretTsImport(captures: CaptureMatch): ParsedImport | null {
  // Markers attached by `splitImportStatement` (import-decomposer.ts):
  //   @import.kind      : one of the kinds documented there
  //   @import.name      : imported name from the source module
  //   @import.alias     : local alias name (for default / aliased / namespace forms)
  //   @import.source    : module path (always present except dynamic-unresolved)
  //   @import.type-only : presence-only — this specifier is erased by `tsc`
  const kindCap = captures['@import.kind'];
  const nameCap = captures['@import.name'];
  const aliasCap = captures['@import.alias'];
  const sourceCap = captures['@import.source'];
  const owner = captures['@import.lookup-scope'];
  const lexicalOwner = owner ? { declaredAtScope: owner.text as ScopeId } : {};

  const kind = kindCap?.text;
  if (kind === undefined) return null;

  // Spread rather than `typeOnly: <boolean>` so a value import keeps the exact
  // object shape it had before this marker existed — every `ParsedImport`
  // equality assertion in the suite compares whole objects.
  // `NO_TYPE_ONLY` is shared rather than a fresh `{}` per import: the spread
  // reads it and never retains it, and the ~99% of imports that are not
  // type-only would otherwise each allocate an object to contribute nothing.
  const typeOnly: { typeOnly?: true } =
    captures['@import.type-only'] !== undefined ? { typeOnly: true } : NO_TYPE_ONLY;
  const publication = captures['@import.exports-only'] === undefined ? {} : { exportsOnly: true };

  switch (kind) {
    case 'default': {
      // `import D from './m'` — semantically "alias for the module's
      // default export". We map to ParsedImport `alias` with
      // importedName='default' so the finalize algorithm looks up the
      // target module's `default` export for cross-file resolution.
      if (sourceCap === undefined || aliasCap === undefined) return null;
      return {
        kind: 'alias',
        ...lexicalOwner,
        localName: aliasCap.text,
        importedName: 'default',
        alias: aliasCap.text,
        targetRaw: sourceCap.text,
        ...typeOnly,
      };
    }
    case 'named': {
      // Module keys use their semantic identifier spelling; local bindings keep
      // their written spelling to match ordinary scope captures and graph IDs.
      // `import { X } from './m'` (plus type-only forms).
      if (sourceCap === undefined || nameCap === undefined) return null;
      return {
        kind: 'named',
        ...lexicalOwner,
        localName: nameCap.text,
        importedName: canonicalTypeScriptName(nameCap.text),
        targetRaw: sourceCap.text,
        ...typeOnly,
      };
    }
    case 'named-alias': {
      // `import { X as Y } from './m'`.
      if (sourceCap === undefined || nameCap === undefined || aliasCap === undefined) {
        return null;
      }
      const importedName = canonicalModuleExportName(nameCap.text);
      if (importedName === null) return null;
      return {
        kind: 'alias',
        ...lexicalOwner,
        localName: aliasCap.text,
        importedName,
        alias: aliasCap.text,
        targetRaw: sourceCap.text,
        ...typeOnly,
      };
    }
    case 'namespace': {
      // `import * as N from './m'` — `N` binds the whole module.
      if (sourceCap === undefined || aliasCap === undefined) return null;
      return {
        kind: 'namespace',
        ...lexicalOwner,
        localName: aliasCap.text,
        importedName: sourceCap.text,
        targetRaw: sourceCap.text,
        ...typeOnly,
      };
    }
    case 'reexport': {
      // Re-export names are public module keys, not local lexical bindings.
      // Decode them just like the names requested from the source module.
      // `export { X } from './m'`.
      if (sourceCap === undefined || nameCap === undefined) return null;
      const name = canonicalModuleExportName(nameCap.text);
      if (name === null) return null;
      return {
        kind: 'reexport',
        localName: name,
        importedName: name,
        targetRaw: sourceCap.text,
        ...typeOnly,
        ...publication,
      };
    }
    case 'reexport-alias': {
      // `export { X as Y } from './m'`.
      if (sourceCap === undefined || nameCap === undefined || aliasCap === undefined) {
        return null;
      }
      const importedName = canonicalModuleExportName(nameCap.text);
      const alias = canonicalModuleExportName(aliasCap.text);
      if (importedName === null || alias === null) return null;
      return {
        kind: 'reexport',
        localName: alias,
        importedName,
        alias,
        targetRaw: sourceCap.text,
        ...typeOnly,
        ...publication,
      };
    }
    case 'reexport-wildcard': {
      // `export * from './m'` — no local name, just a blanket passthrough.
      if (sourceCap === undefined) return null;
      return { kind: 'wildcard', targetRaw: sourceCap.text, ...typeOnly, ...publication };
    }
    case 'reexport-namespace': {
      // `export * as ns from './m'` publishes the target module object.
      if (sourceCap === undefined || aliasCap === undefined) return null;
      const alias = canonicalModuleExportName(aliasCap.text);
      if (alias === null) return null;
      return {
        kind: 'namespace',
        localName: alias,
        importedName: sourceCap.text,
        targetRaw: sourceCap.text,
        ...typeOnly,
        ...publication,
      };
    }
    case 'dynamic': {
      // `import('./m')` / `import(x)`. The decomposer marks literal-
      // string arguments with `@import.literal` so we can promote them
      // to `dynamic-resolved` here — that lets the shared finalizer
      // produce a file-level IMPORTS edge for lazy-loaded modules.
      // Non-literal arguments stay `dynamic-unresolved` (target is
      // runtime-computed and unreachable to the static finalizer).
      const isLiteral = captures['@import.literal'] !== undefined;
      if (isLiteral && sourceCap !== undefined) {
        return { kind: 'dynamic-resolved', targetRaw: sourceCap.text };
      }
      return {
        kind: 'dynamic-unresolved',
        localName: '',
        targetRaw: sourceCap?.text ?? null,
      };
    }
    case 'side-effect': {
      // `import './polyfill'` — bare-source, no local binding. The
      // finalize layer resolves to a target file and emits a
      // file-level IMPORTS edge; no `BindingRef` is materialized.
      if (sourceCap === undefined) return null;
      return { kind: 'side-effect', targetRaw: sourceCap.text };
    }
    default:
      return null;
  }
}

// ─── interpretTypeBinding ─────────────────────────────────────────────────

/**
 * Interpret a `@type-binding.*` capture-match into a `ParsedTypeBinding`.
 *
 * TypeScript-specific strips:
 *
 *   - Trailing `?` on optional parameters: `(u?: User)` → `User`
 *   - `Promise<User>` / `Array<User>` / `ReadonlyArray<User>` / `Readonly<User>`
 *     → `User`  (wrappers that are transparent to chain propagation)
 *   - Single-arg `List<User>` / `Iterable<User>` / `Iterator<User>` —
 *     mirrors Python/C#'s generic-collection strip for for-of loops
 *   - Trailing `[]` on array types: `User[]` → `User`
 *   - Nullable unions: `User | null` / `User | undefined` / `null | User`
 *     → `User`
 *   - Dotted qualifiers: `models.User` → `User`  (unless the suffix is
 *     a known collection accessor we'd want to preserve — none apply
 *     to TS today, since TS uses `.values()` / `.keys()` call syntax)
 */
export function interpretTsTypeBinding(captures: CaptureMatch): ParsedTypeBinding | null {
  const nameCap = captures['@type-binding.name'];
  const typeCap = captures['@type-binding.type'];
  if (nameCap === undefined || typeCap === undefined) return null;

  // A literal owner is an identifier. Even `object` and `unknown` can name
  // concrete values, so do not run them through annotation normalization.
  if (captures['@type-binding.value-owner']) {
    return {
      boundName: canonicalTypeScriptName(nameCap.text),
      rawTypeName: canonicalTypeScriptName(typeCap.text),
      source: 'self',
      lookupPurpose: 'value',
    };
  }

  // Readonly/array/nullable wrappers can stack; apply passes until a
  // fixed point (bounded by the text length since every strip monotonically
  // shrinks the string).
  let rawType = normalizeBindingType(typeCap.text);
  // Destructuring / member-alias / map-tuple / dotted-call-alias bindings
  // carry receiver paths or sentinel strings that must survive verbatim.
  // Also preserve dotted member-call callee text (`svc.getUser`) for
  // `@type-binding.alias` — stripQualifier would reduce it to `getUser`,
  // breaking compound-receiver's `obj.method()` split.
  const isDestructured = captures['@type-binding.destructured'] !== undefined;
  const isMemberAlias = captures['@type-binding.member-alias'] !== undefined;
  const isMapTupleEntry = captures['@type-binding.map-tuple-entry'] !== undefined;
  const isInstanceofNarrow = captures['@type-binding.instanceof-narrow'] !== undefined;
  const isAlias = captures['@type-binding.alias'] !== undefined;
  const preserveRawTypeName =
    isDestructured ||
    isMemberAlias ||
    isMapTupleEntry ||
    isInstanceofNarrow ||
    (isAlias && rawType.includes('.'));
  if (!preserveRawTypeName) {
    rawType = stripQualifier(rawType);
  }

  // Drop non-discriminating / wildcard types — `as any` / `as unknown`
  // should not block a more-informative sibling binding (typically the
  // constructor-inferred capture from the inner `new_expression`). By
  // returning null here we let the scope-extractor's tie-break select
  // the next-best binding for the same name.
  if (UNINFORMATIVE_TYPES.has(rawType)) return null;

  // Anchor captures distinguish the source of the binding. Order
  // matters: more-specific anchors take precedence. `this` is a
  // TypeScript-specific receiver synthesized in `receiver-binding.ts`
  // (Unit 3); treat it as `self` for Registry.lookup parity with
  // Python/C#.
  let source: TypeRef['source'] = 'parameter-annotation';
  if (captures['@type-binding.this'] !== undefined) source = 'self';
  else if (captures['@type-binding.constructor'] !== undefined) source = 'constructor-inferred';
  else if (captures['@type-binding.assertion'] !== undefined) source = 'annotation';
  else if (captures['@type-binding.annotation'] !== undefined) source = 'annotation';
  else if (captures['@type-binding.member-alias'] !== undefined) source = 'assignment-inferred';
  else if (captures['@type-binding.alias'] !== undefined) source = 'assignment-inferred';
  else if (captures['@type-binding.return'] !== undefined) source = 'return-annotation';
  else if (captures['@type-binding.parameter-property'] !== undefined) source = 'annotation';
  else if (captures['@type-binding.destructured'] !== undefined) source = 'assignment-inferred';
  else if (captures['@type-binding.map-tuple-entry'] !== undefined) source = 'assignment-inferred';
  else if (captures['@type-binding.instanceof-narrow'] !== undefined) source = 'annotation';

  return { boundName: canonicalTypeScriptName(nameCap.text), rawTypeName: rawType, source };
}

function normalizeBindingType(text: string): string {
  let type = text.trim();
  for (;;) {
    const next = stripArraySuffix(stripGeneric(stripNullableUnion(stripReadonly(type))));
    if (next === type) return type;
    type = next;
  }
}

const QUALIFIED_NAME =
  /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*(?:\.[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*)+$/u;

/** Recover an erased qualifier only when it denotes an actual module namespace. */
export function tsQualifiedTypeLookupSpelling(
  typeRef: TypeRef,
  scopes?: ScopeResolutionIndexes,
): { spelling: string; scope: ScopeId } | null | undefined {
  const written = typeRef.declaredSpelling;
  if (!written?.includes('.') || typeRef.rawName.includes('.') || scopes === undefined) {
    return undefined;
  }
  // Consume each whitespace run once and remove runs adjoining a dot.
  const spelling = canonicalTypeScriptName(normalizeBindingType(written)).replace(
    /\s+/g,
    (space: string, offset: number, text: string) =>
      text[offset - 1] === '.' || text[offset + space.length] === '.' ? '' : space,
  );
  if (!QUALIFIED_NAME.test(spelling) || !spelling.endsWith(`.${typeRef.rawName.trim()}`)) {
    return undefined;
  }
  const root = spelling.slice(0, spelling.indexOf('.'));
  const claim = lookupNameClaim(typeRef.declaredAtScope, root, scopes, {
    position: typeRef.lookupPosition,
    purpose: typeRef.lookupPurpose ?? 'type',
  });
  if (claim.scope && claim.imports.some((edge) => edge.kind === 'namespace'))
    return { spelling, scope: claim.scope.id };
  const local = publishedNamespaceMember(
    claim.bindings,
    spelling.split('.').slice(1),
    scopes,
    typeRef.lookupPurpose ?? 'type',
  );
  return local ? { spelling: local.local, scope: local.scope } : null;
}

/** Types that carry no discriminating information for chain resolution.
 *  `any` / `unknown` / `object` / `never` / `void` match anything, so a
 *  sibling capture (e.g. a constructor-inferred type from `new X() as any`)
 *  is strictly preferable. Empty string emerges from malformed captures
 *  and is also useless. `null` / `undefined` shouldn't survive
 *  stripNullableUnion but are listed here for defense-in-depth. */
const UNINFORMATIVE_TYPES: ReadonlySet<string> = new Set([
  '',
  'any',
  'unknown',
  'object',
  'never',
  'void',
  'null',
  'undefined',
]);

/** `readonly User[]` → `User[]`. Applied before stripArraySuffix so
 *  `readonly User[]` reduces through the same pipeline. */
function stripReadonly(text: string): string {
  if (text.startsWith('readonly ')) return text.slice('readonly '.length).trim();
  return text;
}

/** `User | null` / `User | undefined` / `null | User | undefined` → `User`.
 *  Any number of `null` / `undefined` arms may appear; collapse to the
 *  single remaining discriminating arm. Preserves multi-arm unions
 *  of real types (`User | Admin`) since the concrete receiver type is
 *  ambiguous. */
function stripNullableUnion(text: string): string {
  const parts = text.split('|').map((p) => p.trim());
  if (parts.length < 2) return text;
  const NULLS = new Set(['null', 'undefined']);
  const nonNull = parts.filter((p) => !NULLS.has(p));
  if (nonNull.length === 1) return nonNull[0];
  return text;
}

/** Single-arg generic wrappers transparent to receiver-type chain
 *  propagation: `Promise<X>`, `Array<X>`, `ReadonlyArray<X>`,
 *  `Readonly<X>`, `Iterable<X>`, `Iterator<X>`, `Set<X>`, `List<X>`,
 *  `Map<X>` (single-arg form rare but kept for completeness), etc.
 *  Multi-arg generics (`Map<K, V>`, `Record<K, V>`) are left alone —
 *  element semantics aren't unambiguous. */
function stripGeneric(text: string): string {
  const single = text.match(
    /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?(?:Promise|Array|ReadonlyArray|Readonly|Iterable|Iterator|AsyncIterable|AsyncIterator|AsyncGenerator|Generator|Set|ReadonlySet|List|Awaited)<([^,<>]+)>$/,
  );
  if (single !== null) return single[1].trim();
  return text;
}

/** `User[]` / `(User)[]` → `User`. Chained `User[][]` unwraps one
 *  level at a time per resolve pass. */
function stripArraySuffix(text: string): string {
  if (text.length > 2 && text.endsWith('[]')) {
    const inner = text.slice(0, -2).trim();
    // Unwrap a single pair of parentheses introduced for precedence
    // disambiguation: `(User | Admin)[]` — we leave the union intact
    // but drop the parens.
    if (inner.startsWith('(') && inner.endsWith(')')) {
      return inner.slice(1, -1).trim();
    }
    return inner;
  }
  return text;
}

/** `models.User` → `User`. TS doesn't carry a qualified-suffix exception
 *  list today — `.values()` / `.keys()` use method-call syntax and are
 *  resolved via the member-call chain, not via a dotted type. */
function stripQualifier(text: string): string {
  const lastDot = text.lastIndexOf('.');
  if (lastDot === -1) return text;
  return text.slice(lastDot + 1);
}

/**
 * Would this interpreter reduce `text` to the type it CONTAINS rather than to
 * the type it names? True for the array suffix (`Repo[]`) and for every
 * transparent wrapper on {@link stripGeneric}'s list (`Array<Repo>`,
 * `Promise<Repo>`, `Set<Repo>`, …).
 *
 * Exported for the ONE caller that must decline exactly what this returns true
 * for: the JavaScript provider's JSDoc `@type` FIELD binding (#2833). Element
 * reduction is right where it was built — a chain step, a `for…of` variable, an
 * awaited value — and wrong for a field, whose declared type IS the container:
 * a field annotated `{Repo[]}` reduced to `Repo` makes `this.repos.find(…)`,
 * an Array method call, resolve to a repository class's own `find`. A wrong
 * edge, which #2833 treats as strictly worse than a missing one.
 *
 * A predicate rather than a copied name list on purpose: the list lives in
 * `stripGeneric` and a second copy would drift out of sync silently, exactly
 * the failure mode `python/interpret.ts` records for its own reduction.
 */
export function reducesToContainedType(text: string): boolean {
  const trimmed = stripReadonly(text.trim());
  return stripArraySuffix(trimmed) !== trimmed || stripGeneric(trimmed) !== trimmed;
}
