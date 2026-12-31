/** Parse a positive vector width without accepting suffixes or rounding integers. */
export function parseEmbeddingDimensions(raw: string): number | null {
  const value = raw.trim();
  if (!/^\d+$/.test(value)) return null;
  const dimensions = Number(value);
  return Number.isSafeInteger(dimensions) && dimensions > 0 ? dimensions : null;
}
