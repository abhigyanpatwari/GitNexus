/**
 * Capture-match → semantic-shape interpreters for C#.
 *
 *   - `interpretCsharpImport`     → `ParsedImport`
 *   - `interpretCsharpTypeBinding` → `ParsedTypeBinding`
 *
 * The using-directive matches arrive pre-decomposed by
 * `emitCsharpScopeCaptures` (one import per match, with synthesized
 * `@import.kind/source/name/alias` markers). Type-binding matches arrive
 * from the raw query captures — each `@type-binding.*` anchor carries
 * `@type-binding.name` + `@type-binding.type`.
 */

import type { CaptureMatch, ParsedImport, ParsedTypeBinding, TypeRef } from 'gitnexus-shared';

// ─── interpretImport ──────────────────────────────────────────────────────

export type CsharpParsedImport = ParsedImport & {
  readonly writtenTarget?: string;
  readonly importsMembers?: boolean;
  readonly externalAlias?: boolean;
};

export function interpretCsharpImport(captures: CaptureMatch): CsharpParsedImport | null {
  const external = captures['@import.external-alias']?.text;
  if (external) {
    return {
      kind: 'alias',
      localName: external,
      alias: external,
      importedName: '*',
      targetRaw: external + '::',
      externalAlias: true,
    };
  }
  const kindCap = captures['@import.kind'];
  const sourceCap = captures['@import.source'];
  const nameCap = captures['@import.name'];
  const aliasCap = captures['@import.alias'];

  const kind = kindCap?.text;
  if (kind === undefined || sourceCap === undefined) return null;
  const writtenTarget = captures['@import.written-target']?.text;
  const modifiers = {
    ...(captures['@import.global'] ? { global: true } : {}),
    ...(writtenTarget ? { writtenTarget } : {}),
  };

  switch (kind) {
    case 'namespace': {
      // `using System;` / `using System.Collections.Generic;`
      // Bind the last segment as the local name so `Generic.Foo`-style
      // qualifier references resolve. Full path is the resolution target.
      return {
        kind: 'namespace',
        localName: nameCap?.text ?? sourceCap.text.split('.').pop() ?? sourceCap.text,
        importedName: sourceCap.text,
        targetRaw: sourceCap.text,
        ...modifiers,
      };
    }
    case 'alias': {
      // `using Dict = System.Collections.Generic.Dictionary<string, int>;`
      // The decomposer already stripped generic args from source.
      if (aliasCap === undefined) return null;
      const importedName = sourceCap.text.split('.').pop() ?? sourceCap.text;
      return {
        kind: 'alias',
        localName: aliasCap.text,
        importedName,
        alias: aliasCap.text,
        targetRaw: sourceCap.text,
        ...modifiers,
      };
    }
    case 'static': {
      // `using static System.Math;` — brings static members of Math into
      // unqualified scope. Semantically closest to a wildcard, but we
      // map to `namespace` here so finalize emits the File→File IMPORTS
      // edge without requiring `expandsWildcardTo` (which would list
      // every exported member). Static-member unqualified-access is a
      // deferred limitation; the usual cross-file lookup via
      // namespace-siblings covers `Target.Member` calls.
      const lastSegment = sourceCap.text.split('.').pop() ?? sourceCap.text;
      return {
        kind: 'namespace',
        importsMembers: true,
        localName: lastSegment,
        importedName: sourceCap.text,
        targetRaw: sourceCap.text,
        ...modifiers,
      };
    }
    default:
      return null;
  }
}

// ─── interpretTypeBinding ─────────────────────────────────────────────────

export function interpretCsharpTypeBinding(captures: CaptureMatch): ParsedTypeBinding | null {
  const nameCap = captures['@type-binding.name'];
  const typeCap = captures['@type-binding.type'];
  if (nameCap === undefined || typeCap === undefined) return null;

  const withoutNullable = stripNullable(typeCap.text.trim());
  // A scoped local or dynamic store describes the receiver itself, including any array or generic wrapper.
  if (captures['@type-binding.extent'])
    return {
      boundName: nameCap.text,
      // A cast's qualifier is looked up through the written type, as a parameter's is.
      rawTypeName: captures['@csharp.cast-target']
        ? stripQualifier(withoutNullable)
        : withoutNullable,
      source: 'annotation',
      ...(captures['@csharp.dynamic-store'] ? { declaredSpelling: 'dynamic' } : {}),
    };
  const rawType =
    captures['@type-binding.nullable-field'] !== undefined
      ? nullableFieldReceiverType(withoutNullable)
      : stripQualifier(stripGeneric(withoutNullable));
  if (rawType === null) return null;

  // Anchor captures distinguish the source of the binding. Order
  // matters: more-specific anchors take precedence.
  let source: TypeRef['source'] = 'parameter-annotation';
  if (captures['@type-binding.self'] !== undefined) source = 'self';
  else if (captures['@type-binding.constructor'] !== undefined) source = 'constructor-inferred';
  else if (captures['@type-binding.annotation'] !== undefined) source = 'annotation';
  else if (captures['@type-binding.alias'] !== undefined) source = 'assignment-inferred';
  else if (captures['@type-binding.return'] !== undefined) source = 'return-annotation';

  return { boundName: nameCap.text, rawTypeName: rawType, source };
}

/** Keep the written namespace when the return capture has already unwrapped a task. */
export function qualifiedAwaitedResult(ref: TypeRef): string | undefined {
  if (ref.source !== 'return-annotation' || !ref.declaredSpelling) return undefined;
  // Normalize the task wrapper only. Its result may have its own global:: qualifier.
  const spelling = stripNullable(ref.declaredSpelling.trim()).replace(/^global::/, '');
  if (!/(?:^|\.)(?:Value)?Task</.test(spelling)) return undefined;
  const result = stripGeneric(spelling);
  // The binding key is canonical (Row), but the written result may be Vendor.@Row.
  if (result !== spelling && (result.includes('.') || result.includes('::')))
    return stripNullable(result);
  return undefined;
}

/** A nullable field retains its wrapper. An outer qualifier needs namespace-aware lookup. */
function nullableFieldReceiverType(type: string): string | null {
  // Comments and generic arguments can contain dots outside the receiver name.
  const spelling = type.replace(/\/\*[\s\S]*?\*\/|\/\/[^\r\n]*/g, '');
  let depth = 0;
  for (const char of spelling) {
    if (char === '<') depth++;
    else if (char === '>') depth = Math.max(0, depth - 1);
    else if (char === '.' && depth === 0) return null;
  }
  return type;
}

/** Member accesses we want to preserve through qualifier stripping.
 *  Dictionary/collection views (`data.Values`, `data.Keys`) survive
 *  so the compound-receiver pass can unwrap the receiver's generic
 *  type (Dictionary<K,V>) based on the suffix. */
const COLLECTION_ACCESSOR_SUFFIXES = new Set(['Values', 'Keys']);

/** `User?` → `User`. */
function stripNullable(text: string): string {
  if (text.endsWith('?')) return text.slice(0, -1).trim();
  return text;
}

/**
 * Unwrap a single-arg generic collection wrapper — `List<User>`,
 * `IEnumerable<User>`, `Task<User>` — to its element type. Mirrors
 * Python's `stripGeneric` behavior so for-loop and chain propagation
 * work on the element type.
 *
 * Multi-arg generics (`Dictionary<string, User>`, `Func<int, User>`)
 * are left alone — element semantics aren't unambiguous.
 */
function stripGeneric(text: string): string {
  const single = text.match(
    /^(?:[A-Za-z_][A-Za-z0-9_.]*\.)?(?:List|IList|IEnumerable|ICollection|IReadOnlyList|IReadOnlyCollection|HashSet|ISet|Task|ValueTask|Nullable|IAsyncEnumerable)<([^,<>]+)>$/,
  );
  if (single !== null) return single[1].trim();
  return text;
}

/** `System.Collections.User` → `User`. Preserves dotted paths whose
 *  final segment is a known Dictionary/collection accessor (`.Values`,
 *  `.Keys`, `.Count`, etc.) so downstream resolvers can unwrap the
 *  receiver's generic type based on the suffix — `data.Values` →
 *  element type of `data`'s Dictionary<K,V>. */
function stripQualifier(text: string): string {
  // Strip only the outermost qualifier: the last `.` at generic nesting depth 0.
  // This preserves F41 (never cut inside `Dictionary<string, Ns.User>`) AND
  // nested types through a generic outer (`Ns.Outer<int>.Inner` → `Inner`, not
  // `Outer<int>.Inner` — #2046 P3).
  let depth = 0;
  let lastDotAtDepth0 = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '<') depth++;
    else if (c === '>') depth = Math.max(0, depth - 1);
    else if (c === '.' && depth === 0) lastDotAtDepth0 = i;
  }
  if (lastDotAtDepth0 === -1) return text;
  const tail = text.slice(lastDotAtDepth0 + 1);
  if (COLLECTION_ACCESSOR_SUFFIXES.has(tail)) return text;
  return tail;
}
