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
  TypeParameter,
  TypeRef,
} from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import { lookupNameClaim } from '../../scope-resolution/scope/walkers.js';
import {
  canonicalModuleExportName,
  canonicalTypeScriptName,
  SIMPLE_IDENT_RE,
} from './identifiers.js';
import {
  splitTopLevelArguments,
  typeApplicationArguments,
} from '../../utils/template-arguments.js';
import { syntaxOffsets, ungroupedOffsets } from '../../utils/type-parameters.js';
import { ITERABLE_FIELD_PREFIX, iterableContainer } from './iteration.js';

export const PROMISE_APPLICATION = /^(Promise(?:Like)?)\s*</u;
export const ARRAY_APPLICATION = /^(?:globalThis\.)?(?:Array|ReadonlyArray)(?=\s*<)/u;

/** Only await consumes a promise. Keep the same wrapper and arguments
 * whichever side of the annotation contains null or undefined. */
export function nullablePromiseArm(text: string) {
  if (!text.includes('|') || !text.includes('Promise')) return;
  const arm = stripNullableUnion(text);
  if (arm !== text && PROMISE_APPLICATION.test(arm))
    return { rawTypeName: arm, declaredSpelling: arm };
}

/** Shared empty result for the non-type-only path — see `typeOnly` below. */
const NO_TYPE_ONLY: { typeOnly?: true } = Object.freeze({});

// ─── interpretImport ──────────────────────────────────────────────────────

/** Destructuring can give require() and await import() identical binding shapes.
 * Keep the loader on the provider's parsed import through worker and cache replay. */
export type TsParsedImport = ParsedImport & {
  readonly loader?: 'import' | 'require';
  /** A synthetic module reserves the name without providing a JS declaration. */
  readonly dataOnly?: true;
  /** A local loader is shadowed. Only a compiler-generated Node ESM loader is reliable. */
  readonly requiresNodeEsm?: true;
};

type ImportForm = Pick<TsParsedImport, 'loader' | 'dataOnly' | 'requiresNodeEsm'>;

function importForm(captures: CaptureMatch): ImportForm {
  if (captures['@import.data']) return { dataOnly: true };
  if (captures['@import.node-loader']) return { loader: 'require', requiresNodeEsm: true };
  const loader = captures['@import.loader']?.text;
  if (loader === 'require' || loader === 'import') return { loader };
  return {};
}

/** Only a literal dynamic import can produce a file dependency. */
function dynamicImport(captures: CaptureMatch): TsParsedImport {
  const source = captures['@import.source'];
  if (captures['@import.literal'] && source)
    return { kind: 'dynamic-resolved', targetRaw: source.text };
  return { kind: 'dynamic-unresolved', localName: '', targetRaw: source?.text ?? null };
}

export function interpretTsImport(captures: CaptureMatch): TsParsedImport | null {
  // Markers attached by `splitImportStatement` (import-decomposer.ts):
  //   @import.kind      : one of the kinds documented there
  //   @import.name      : imported name from the source module
  //   @import.alias     : local alias name (for default / aliased / namespace forms)
  //   @import.source    : module path (always present except dynamic-unresolved)
  //   @import.type-only : presence-only — this specifier is erased by `tsc`
  const kind = captures['@import.kind']?.text;
  const sourceCap = captures['@import.source'];
  // Keep the capture for lexical shadowing. Named re-exports reserve their
  // names against stars. A namespace already has its own local declaration.
  if (captures['@import.data'] && !captures['@import.type-only']) {
    if (!captures['@import.exports-only'])
      return sourceCap ? { kind: 'side-effect', targetRaw: sourceCap.text } : null;
    if (kind === 'reexport-namespace') return null;
  }
  if (kind === 'dynamic') return dynamicImport(captures);

  if (kind === undefined || sourceCap === undefined) return null;
  const form = importForm(captures);

  // Spread rather than `typeOnly: <boolean>` so a value import keeps the exact
  // object shape it had before this marker existed — every `ParsedImport`
  // equality assertion in the suite compares whole objects.
  // `NO_TYPE_ONLY` is shared rather than a fresh `{}` per import: the spread
  // reads it and never retains it, and the ~99% of imports that are not
  // type-only would otherwise each allocate an object to contribute nothing.
  const typeOnly: { typeOnly?: true } =
    captures['@import.type-only'] !== undefined ? { typeOnly: true } : NO_TYPE_ONLY;
  if (kind === 'side-effect')
    return { kind: 'side-effect', targetRaw: sourceCap.text, ...form, ...typeOnly };
  if (kind.startsWith('reexport')) return reexportBinding(captures, sourceCap.text, form, typeOnly);
  return localImportBinding(captures, sourceCap.text, form, typeOnly);
}

function localImportBinding(
  captures: CaptureMatch,
  targetRaw: string,
  form: ImportForm,
  typeOnly: typeof NO_TYPE_ONLY,
): TsParsedImport | null {
  const nameCap = captures['@import.name'];
  const aliasCap = captures['@import.alias'];
  const owner = captures['@import.lookup-scope'];
  const lexicalOwner = owner ? { declaredAtScope: owner.text as ScopeId, ...form } : form;

  switch (captures['@import.kind']?.text) {
    case 'default': {
      // `import D from './m'` — semantically "alias for the module's
      // default export". We map to ParsedImport `alias` with
      // importedName='default' so the finalize algorithm looks up the
      // target module's `default` export for cross-file resolution.
      if (aliasCap === undefined) return null;
      return {
        kind: 'alias',
        ...lexicalOwner,
        localName: aliasCap.text,
        importedName: 'default',
        alias: aliasCap.text,
        targetRaw,
        ...typeOnly,
      };
    }
    case 'named': {
      // Module keys use their semantic identifier spelling; local bindings keep
      // their written spelling to match ordinary scope captures and graph IDs.
      // `import { X } from './m'` (plus type-only forms).
      if (nameCap === undefined) return null;
      return {
        kind: 'named',
        ...lexicalOwner,
        localName: nameCap.text,
        importedName: canonicalTypeScriptName(nameCap.text),
        targetRaw,
        ...typeOnly,
      };
    }
    case 'named-alias': {
      // `import { X as Y } from './m'`.
      if (nameCap === undefined || aliasCap === undefined) {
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
        targetRaw,
        ...typeOnly,
      };
    }
    case 'namespace': {
      // `import * as N from './m'` — `N` binds the whole module.
      if (aliasCap === undefined) return null;
      return {
        kind: 'namespace',
        ...lexicalOwner,
        localName: aliasCap.text,
        importedName: targetRaw,
        targetRaw,
        ...typeOnly,
      };
    }
    default:
      return null;
  }
}

function reexportBinding(
  captures: CaptureMatch,
  targetRaw: string,
  form: ImportForm,
  typeOnly: typeof NO_TYPE_ONLY,
): TsParsedImport | null {
  const nameCap = captures['@import.name'];
  const aliasCap = captures['@import.alias'];
  const publication = {
    ...(captures['@import.exports-only'] && { exportsOnly: true }),
    ...(captures['@import.creates-binding'] && { createsExportBinding: true as const }),
  };
  switch (captures['@import.kind']?.text) {
    case 'reexport': {
      // Re-export names are public module keys, not local lexical bindings.
      // Decode them just like the names requested from the source module.
      // `export { X } from './m'`.
      if (nameCap === undefined) return null;
      const name = canonicalModuleExportName(nameCap.text);
      if (name === null) return null;
      return {
        kind: 'reexport',
        localName: name,
        importedName: name,
        targetRaw,
        ...form,
        ...typeOnly,
        ...publication,
      };
    }
    case 'reexport-alias': {
      // `export { X as Y } from './m'`.
      if (nameCap === undefined || aliasCap === undefined) {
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
        targetRaw,
        ...form,
        ...typeOnly,
        ...publication,
      };
    }
    case 'reexport-wildcard': {
      // `export * from './m'` — no local name, just a blanket passthrough.
      return { kind: 'wildcard', targetRaw, ...form, ...typeOnly, ...publication };
    }
    case 'reexport-namespace': {
      // `export * as ns from './m'` publishes the target module object.
      if (aliasCap === undefined) return null;
      const alias = canonicalModuleExportName(aliasCap.text);
      if (alias === null) return null;
      return {
        kind: 'namespace',
        localName: alias,
        importedName: targetRaw,
        targetRaw,
        ...form,
        ...typeOnly,
        ...publication,
      };
    }
    default:
      return null;
  }
}

// ─── interpretTypeBinding ─────────────────────────────────────────────────

function explicitReceiverType(captures: CaptureMatch, type: string): string | undefined {
  // An explicit unknown receiver blocks the implicit static class receiver.
  if (captures['@type.declared-this']) return 'unknown';
  // A constructor names a value, even when an import is named any or unknown.
  if (captures['@type-binding.constructor']) return type;
  // A declared never operand satisfies even a parameter of type never.
  if (
    type === 'never' &&
    (captures['@type-binding.parameter'] || captures['@type-binding.annotation'])
  )
    return type;
  // A wildcard element cannot identify an owner, but the written array
  // still determines the arguments of a spread call.
  if (
    (captures['@type-binding.parameter'] || captures['@type-binding.annotation']) &&
    (type.endsWith('[]') || ARRAY_APPLICATION.test(type))
  )
    return type;
}

/**
 * Interpret a `@type-binding.*` capture-match into a `ParsedTypeBinding`.
 *
 * TypeScript-specific strips:
 *
 *   - Trailing `?` on optional parameters: `(u?: User)` → `User`
 *   - `Array<User>` / `ReadonlyArray<User>` / `Readonly<User>`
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

  // A parameter uses its own verified class binding. An immutable alias
  // retains the query independently of its executable initializer.
  const query = captures['@type.constructor-value'];
  if (query)
    return classQueryBinding(
      captures,
      canonicalTypeScriptName(nameCap.text),
      query.text,
      typeCap.text,
    );

  const member = captures['@type.iterable-member'];
  if (member) {
    if (
      captures['@type.optional-member'] ||
      (!typeCap.text.endsWith('[]') && !iterableContainer.test(typeCap.text))
    )
      return null;
    return {
      boundName: ITERABLE_FIELD_PREFIX + canonicalTypeScriptName(nameCap.text + '.' + member.text),
      rawTypeName: typeCap.text,
      source: 'annotation',
    };
  }

  const iteration = captures['@type.iteration'];
  if (iteration) {
    return {
      boundName: canonicalTypeScriptName(nameCap.text),
      rawTypeName: iteration.text,
      declaredSpelling: iteration.text,
      source: 'assignment-inferred',
    };
  }

  // A qualifier or union can belong to an inner type or conditional branch.
  // Keep the whole annotation until its receiver is known.
  const promise = nullablePromiseArm(typeCap.text);
  if (
    promise ||
    captures['@type.projection'] ||
    PROMISE_APPLICATION.test(typeCap.text) ||
    hasOuterConditional(typeCap.text)
  ) {
    return {
      boundName: canonicalTypeScriptName(nameCap.text),
      ...(promise ?? { rawTypeName: typeCap.text }),
      source: bindingSource(captures),
    };
  }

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
  const isAlias = captures['@type-binding.alias'] !== undefined;
  // An instanceof constructor uses the same leaf and published path as an annotation.
  const preserveRawTypeName = isDestructured || isMemberAlias || isMapTupleEntry || isAlias;
  if (!preserveRawTypeName) {
    rawType = stripQualifier(rawType);
  }

  // Drop non-discriminating / wildcard types — `as any` / `as unknown`
  // should not block a more-informative sibling binding (typically the
  // constructor-inferred capture from the inner `new_expression`). By
  // returning null here we let the scope-extractor's tie-break select
  // the next-best binding for the same name.
  if (UNINFORMATIVE_TYPES.has(rawType)) {
    const explicit = explicitReceiverType(captures, typeCap.text);
    if (!explicit) return null;
    rawType = explicit;
  }

  const constructorArgs = captures['@type.constructor-arguments'];
  const declaredSpelling = constructorArgs
    ? typeCap.text + constructorArgs.text
    : captures['@type.iterator']?.text;
  return {
    boundName: canonicalTypeScriptName(nameCap.text),
    rawTypeName: rawType,
    ...(declaredSpelling ? { declaredSpelling } : {}),
    source: bindingSource(captures),
  };
}

function classQueryBinding(
  captures: CaptureMatch,
  boundName: string,
  target: string,
  declaredSpelling: string,
): ParsedTypeBinding {
  const alias = captures['@type-binding.alias'] ?? captures['@type-binding.member-alias'];
  return {
    boundName,
    rawTypeName: alias ? target : boundName,
    declaredSpelling,
    source: alias ? 'assignment-inferred' : 'parameter-annotation',
    lookupPurpose: 'value',
  };
}

/** More specific anchors take precedence when a binding carries several captures. */
function bindingSource(captures: CaptureMatch): TypeRef['source'] {
  if (captures['@type-binding.this'] !== undefined) return 'self';
  if (captures['@type-binding.constructor'] !== undefined) return 'constructor-inferred';
  if (
    captures['@type-binding.assertion'] !== undefined ||
    captures['@type-binding.annotation'] !== undefined
  )
    return 'annotation';
  if (
    captures['@type-binding.member-alias'] !== undefined ||
    captures['@type-binding.alias'] !== undefined
  )
    return 'assignment-inferred';
  if (captures['@type-binding.return'] !== undefined) return 'return-annotation';
  if (captures['@type-binding.parameter-property'] !== undefined) return 'annotation';
  if (
    captures['@type-binding.destructured'] !== undefined ||
    captures['@type-binding.map-tuple-entry'] !== undefined
  )
    return 'assignment-inferred';
  if (captures['@type-binding.instanceof-narrow'] !== undefined) return 'annotation';
  return 'parameter-annotation';
}

function normalizeBindingType(text: string): string {
  let type = text.trim();
  for (;;) {
    const next = stripArraySuffix(stripGeneric(stripNullableUnion(stripReadonly(type))));
    if (next === type) return type;
    type = next;
  }
}

/** Only one non-nullish arm can contribute members after a guard or optional access. */
export function tsReceiverName(spelling: string): string | undefined {
  if (!spelling.includes('|')) return tsAppliedName(spelling);
  const base = stripNullableUnion(spelling);
  if (base !== spelling && (SIMPLE_IDENT_RE.test(base) || QUALIFIED_NAME.test(base))) return base;
  return tsAppliedName(base);
}

/** Resolve a named slot without turning an opaque argument into its default.
 * A supplied type belongs to the application, a default to the declaration. */
export function appliedTypeParameter(
  parameters: readonly TypeParameter[],
  spelling: string,
  parameter: string,
) {
  const slot = parameters.findIndex((entry) => entry.name === parameter);
  if (slot < 0) return;
  const supplied = typeApplicationArguments(spelling);
  if (supplied && supplied.length > parameters.length) return null;
  // Defaults may refer to earlier slots. Walk back once and stop as soon
  // as the caller supplied the argument, even for a same-spelled type.
  let name = parameter;
  for (let i = slot; i >= 0; i--) {
    if (parameters[i].name !== name) continue;
    const explicit = supplied?.[i];
    if (explicit !== undefined) return explicit ? { text: explicit, defaulted: false } : null;
    const fallback = parameters[i].defaultType;
    if (!fallback) return null;
    name = fallback;
  }
  if (parameters.some((entry) => entry.name === name)) return null;
  return { text: name, defaulted: true };
}

/** Resolve only a complete application at member lookup. The class still owns
 * the member in Box<T>. An array suffix or indexed access changes the owner. */
export function tsAppliedName(spelling: string): string | undefined {
  const open = spelling.indexOf('<');
  if (open <= 0) return;
  const head = spelling.slice(0, open).trim();
  const name = head.includes('.') ? qualifiedTypeHead(head) : head;
  if (
    (SIMPLE_IDENT_RE.test(name) || QUALIFIED_NAME.test(name)) &&
    typeApplicationArguments(spelling)
  )
    return name;
}

export function isNamedType(spelling: string): boolean {
  return (
    SIMPLE_IDENT_RE.test(spelling) ||
    QUALIFIED_NAME.test(spelling) ||
    tsAppliedName(spelling) !== undefined
  );
}

export function qualifiedTypeHead(name: string) {
  // Consume each whitespace run once and remove runs adjoining a dot.
  return canonicalTypeScriptName(name).replace(
    /\s+/g,
    (space: string, offset: number, text: string) =>
      text[offset - 1] === '.' || text[offset + space.length] === '.' ? '' : space,
  );
}

const QUALIFIED_NAME =
  /^[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*(?:\.[\p{ID_Start}$_][\p{ID_Continue}$\u200C\u200D]*)+$/u;

/** Recover an erased qualifier only when it denotes an actual module namespace. */
export function tsQualifiedTypeLookupSpelling(
  typeRef: TypeRef,
  scopes?: ScopeResolutionIndexes,
): { spelling: string; scope: ScopeId } | null | undefined {
  const self = typeRef.source === 'self';
  const written = typeRef.declaredSpelling ?? (self ? typeRef.rawName : undefined);
  if (!written?.includes('.') || !scopes) return;
  // Constructor calls use the static side. Instance-chain folding must not
  // retry a missed namespace lookup against a local class with the same leaf.
  if (self && written.startsWith('typeof ')) return null;
  // Index steps retain the complete qualified element. Parameter annotations
  // can also carry a normalized leaf that lost its namespace.
  const exact = written === typeRef.rawName;
  // A stored index result can retain the complete applied type while lookup
  // uses its leaf. A user-defined models.List<T> is not its argument.
  const applied = tsAppliedName(written);
  const original =
    exact || applied?.endsWith('.' + typeRef.rawName) ? written : normalizeBindingType(written);
  const spelling =
    (original === written ? applied : tsAppliedName(original)) ?? qualifiedTypeHead(original);
  const leaf = tsAppliedName(typeRef.rawName) ?? typeRef.rawName.trim();
  if (!QUALIFIED_NAME.test(spelling) || (!exact && !spelling.endsWith(`.${leaf}`))) {
    return undefined;
  }
  const root = spelling.slice(0, spelling.indexOf('.'));
  const claim = lookupNameClaim(typeRef.declaredAtScope, root, scopes, {
    position: typeRef.lookupPosition,
    purpose: typeRef.lookupPurpose ?? 'type',
  });
  const local = publishedNamespaceMember(
    claim.bindings,
    spelling.split('.').slice(1),
    scopes,
    typeRef.lookupPurpose ?? 'type',
    claim.imports,
  );
  if (local === undefined && claim.scope && claim.imports.some((edge) => edge.kind === 'namespace'))
    return { spelling, scope: claim.scope.id };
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
export function stripNullableUnion(text: string): string {
  if (!text.includes('|')) return text;
  const names = nonNullableArms(text);
  return names.length === 1 ? names[0] : text;
}

// In an unparenthesized signature the return type consumes the remaining
// union. Parenthesized functions and callbacks inside type arguments do not.
function hasOuterSignature(text: string): boolean {
  if (!text.includes('=>')) return false;
  let depth = 0;
  for (const i of syntaxOffsets(text)) {
    const ch = text[i];
    if ('([{<'.includes(ch)) depth++;
    else if (')]}>'.includes(ch)) {
      depth--;
      if (depth === 0 && ch === ')')
        return text
          .slice(i + 1)
          .trimStart()
          .startsWith('=>');
    }
  }
  return false;
}

// An outer conditional binds less tightly than unions in either branch
// or in the checked type. A conditional inside a type argument does not.
export function hasOuterConditional(text: string): boolean {
  if (!text.includes('?')) return false;
  let depth = 0;
  for (const i of ungroupedOffsets(text)) {
    if (text[i] === '<') depth++;
    else if (text[i] === '>') depth--;
    else if (text[i] === '?' && depth === 0) return true;
  }
  return false;
}

export function nonNullableArms(text: string) {
  if (hasOuterConditional(text)) return [text];
  const arms = splitTopLevelArguments(text, '|');
  if (arms.length > 1 && hasOuterSignature(arms[0])) return [text];
  return arms.filter((part) => part !== 'null' && part !== 'undefined');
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
export function stripQualifier(text: string): string {
  if (!text.includes('.') || text.startsWith('[')) return text;
  const open = text.indexOf('<');
  // A qualifier in an argument belongs to the argument, never to its owner.
  if (open >= 0 && !tsAppliedName(text)) return text;
  const lastDot = text.lastIndexOf('.', open < 0 ? text.length : open);
  return text.slice(lastDot + 1).trimStart();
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
