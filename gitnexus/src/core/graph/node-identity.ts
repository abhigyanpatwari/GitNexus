// CSV normalizes CR and strips these characters. The Unicode flag matches
// lone surrogates while preserving valid supplementary code points.
const INVALID_ID_CHARACTER = /[\x00-\x08\x0B-\x1F\x7F\uD800-\uDFFF\uFFFE\uFFFF]/u;

export const hasInvalidGraphNodeIdChar = (value: string): boolean =>
  INVALID_ID_CHARACTER.test(value);

/** Identity columns must survive CSV encoding and address exactly one node. */
export function assertValidGraphNodeId(
  id: unknown,
  context: string,
  recoveryHint = 'Rebuild with analyze --force.',
): asserts id is string {
  const invalid = typeof id === 'string' ? INVALID_ID_CHARACTER.exec(id) : null;
  if (typeof id === 'string' && id.trim().length > 0 && invalid === null) return;
  const sample = typeof id === 'string' ? JSON.stringify(id.slice(0, 120)) : typeof id;
  // The sample is bounded, so name the offending character and where it sits
  // in the full id: it can lie past the sample, or be invisible in it (#4384).
  const detail =
    typeof id === 'string' && invalid !== null
      ? `; U+${(invalid[0].codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')} at offset ${invalid.index} of ${id.length}`
      : '';
  throw new Error(
    `${context}: invalid graph node ID (${sample}${detail}). Index integrity cannot be verified. ${recoveryHint}`,
  );
}
