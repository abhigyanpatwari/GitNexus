/**
 * Capture-match → semantic-shape interpreters for JavaScript.
 *
 * `interpretJsImport` delegates to `interpretTsImport` for all cases
 * because `emitJsScopeCaptures` synthesizes the same
 * `@import.kind/name/alias/source` markers for both ESM and CJS imports.
 *
 * The `@import.kind` values emitted for CJS by `captures.ts`:
 *
 *   - `'named'`       : `const { X } = require('./m')`     → named import
 *   - `'named-alias'` : `const { X: Y } = require('./m')` → aliased import
 *   - `'namespace'`   : `const X = require('./m')`         → namespace import
 *   - `'side-effect'` : `require('./m')` bare expression   → side-effect
 *
 * These match the kinds `interpretTsImport` already handles for ESM
 * (`import { X }`, `import { X as Y }`, `import * as X`, `import './m'`),
 * so no new branch is needed here.
 *
 * `interpretJsTypeBinding` handles the JS-only `@type-binding.class-field`
 * tag before delegating to `interpretTsTypeBinding`.  The class-field tag
 * is emitted by `synthesizeConstructorFieldBindings` and should produce
 * `source = 'annotation'` — the same strength as an explicit type
 * annotation. Remapping it to `@type-binding.annotation` achieves this
 * without adding a JS-specific branch to the shared TS interpreter
 * (DoD.md §2.2).
 */

import type { CaptureMatch, ParsedTypeBinding } from 'gitnexus-shared';
import {
  interpretTsImport,
  interpretTsTypeBinding,
  type TsParsedImport,
} from '../typescript/interpret.js';
import { jsDocArrayElement } from './jsdoc-arrays.js';
import {
  MAX_UNION_SPELLING_LENGTH,
  parseJsUnionArms,
  stripOuterBalancedParens,
} from './union-receiver.js';

function stripArmQualifier(arm: string): string {
  const dot = arm.lastIndexOf('.');
  return dot === -1 ? arm : arm.slice(dot + 1);
}

/**
 * Normalize JSDoc union spellings before delegating to `interpretTsTypeBinding`:
 * - Unwraps balanced outer `(User | Admin)` / `(User | null)`.
 * - Drops `null` / `undefined` arms when mixed into a multi-arm union.
 * - Strips qualifiers per arm (`ns.User | ns.Admin` -> `User|Admin`) so
 *   `interpretTsTypeBinding`'s whole-string `stripQualifier` does not discard
 *   all arms before the last dot.
 */
function normalizeJsUnionTypeText(rawText: string): string | null {
  const arms = parseJsUnionArms(rawText);
  if (arms === null) return null;
  if (arms) return arms.length === 1 ? arms[0] : arms.map(stripArmQualifier).join('|');
  const unwrapped = stripOuterBalancedParens(rawText);
  if (/[<>{}:]/.test(unwrapped) || unwrapped.endsWith('[]')) return null;
  return unwrapped === rawText.trim() ? null : unwrapped;
}

function jsUnionTypeBinding(
  binding: ParsedTypeBinding,
  written: string,
  normalized: string | null,
) {
  // A valid array can retain its element binding for indexed lookup. Other
  // unsupported unions must survive even if the scope discards declaredSpelling.
  const element = written.length <= MAX_UNION_SPELLING_LENGTH && jsDocArrayElement(written);
  const rawTypeName =
    normalized || (element && parseJsUnionArms(element)) ? binding.rawTypeName : written;
  return { ...binding, rawTypeName, declaredSpelling: written };
}

function shadowedArrayBinding(binding: ParsedTypeBinding, written: string | undefined) {
  // A custom container is neither an indexable array nor a receiver of
  // the methods shared by its element types.
  if (written?.includes('|')) {
    const container = written.startsWith('ReadonlyArray') ? 'ReadonlyArray' : 'Array';
    return { ...binding, rawTypeName: container, declaredSpelling: container };
  }
  // Nested applications can survive normalization. Do not let a later
  // destructuring step reopen an array whose element is shadowed.
  if (jsDocArrayElement(binding.rawTypeName)) return null;
  return { ...binding, declaredSpelling: binding.rawTypeName };
}

export type JsParsedImport = TsParsedImport & {
  /** The real source position is recorded by the inline JSDoc import. */
  readonly forwardedType?: true;
};

export function interpretJsImport(captures: CaptureMatch): JsParsedImport | null {
  if (captures['@import.forwarded-type']) {
    const alias = interpretTsImport(captures);
    return alias && { ...alias, forwardedType: true };
  }
  // A path naming a declaration file can provide JSDoc types, but cannot
  // import a runtime value (TS2846). Package keys can redirect anywhere.
  const path = captures['@import.source'];
  if (path && /^(?:\.{1,2})?\/.*\.d\.[cm]?ts$/.test(path.text)) {
    return interpretTsImport({ ...captures, '@import.type-only': path });
  }
  return interpretTsImport(captures);
}

export function interpretJsTypeBinding(captures: CaptureMatch): ParsedTypeBinding | null {
  // A method's selected declaration carries its return. Only a getter also
  // supplies the value of a property access without an invocation.
  if (
    captures['@type-binding.return']?.text === 'method_definition' &&
    !captures['@type.member-return']
  )
    return null;

  // @type-binding.class-field is a JS-only tag emitted by
  // synthesizeConstructorFieldBindings. Remap it to the standard
  // @type-binding.annotation tag so interpretTsTypeBinding assigns
  // source = 'annotation' without a JS-specific branch in shared code.
  let tags = captures;
  if (captures['@type-binding.class-field'] !== undefined) {
    const { '@type-binding.class-field': classField, ...rest } = captures;
    tags = { ...rest, '@type-binding.annotation': classField };
  }

  const typeCap = tags['@type-binding.type'];
  const unionText = typeCap === undefined ? null : normalizeJsUnionTypeText(typeCap.text);
  const resolvedTags =
    unionText === null || typeCap === undefined
      ? tags
      : { ...tags, '@type-binding.type': { ...typeCap, text: unionText } };

  const binding = interpretTsTypeBinding(resolvedTags);
  if (!binding) return null;
  const written = typeCap?.text.trim();
  const constructed = captures['@jsdoc.constructed-result'];
  if (constructed && written?.includes('.')) {
    return { ...binding, rawTypeName: constructed.text, declaredSpelling: written };
  }
  if (captures['@jsdoc.shadowed-array']) return shadowedArrayBinding(binding, written);
  return written?.includes('|') ? jsUnionTypeBinding(binding, written, unionText) : binding;
}
