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

import type { CaptureMatch, ParsedImport, ParsedTypeBinding } from 'gitnexus-shared';
import { interpretTsImport, interpretTsTypeBinding } from '../typescript/interpret.js';
import { JS_UNION_ARM_RE, NULLISH_ARMS, stripOuterBalancedParens } from './union-receiver.js';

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
  const unwrapped = stripOuterBalancedParens(rawText);
  if (/[<>{}:]/.test(unwrapped) || unwrapped.endsWith('[]')) return null;
  if (!unwrapped.includes('|')) {
    return unwrapped === rawText.trim() ? null : unwrapped;
  }
  const arms = unwrapped
    .split('|')
    .map(stripOuterBalancedParens)
    .filter((arm) => arm.length > 0);
  if (!arms.every((arm) => JS_UNION_ARM_RE.test(arm))) return null;
  const nonNull = arms.filter((arm) => !NULLISH_ARMS.has(arm));
  if (nonNull.length === 0) return null;
  if (nonNull.length === 1) return nonNull[0];
  return nonNull.map(stripArmQualifier).join('|');
}

export function interpretJsImport(captures: CaptureMatch): ParsedImport | null {
  return interpretTsImport(captures);
}

export function interpretJsTypeBinding(captures: CaptureMatch): ParsedTypeBinding | null {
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
  if (captures['@jsdoc.shadowed-array']) {
    // A custom container is neither an indexable array nor a receiver of
    // the methods shared by its element types.
    if (written?.includes('|')) {
      const container = written.startsWith('ReadonlyArray') ? 'ReadonlyArray' : 'Array';
      return { ...binding, rawTypeName: container, declaredSpelling: container };
    }
    return { ...binding, declaredSpelling: binding.rawTypeName };
  }
  // The TypeScript interpreter can strip an import qualifier even when
  // normalization declined the union. Validate dispatch against the source.
  if (written?.includes('|') && written !== binding.rawTypeName) {
    return { ...binding, declaredSpelling: written };
  }
  return binding;
}
