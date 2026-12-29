/**
 * Character-based sliding window chunking (pure, no tree-sitter dependency)
 */

export interface Chunk {
  text: string;
  chunkIndex: number;
  startOffset: number;
  endOffset: number;
  startLine: number;
  endLine: number;
}

/** Only a complete pair starting just before the cut spans two UTF-16 units. */
const splitsSurrogatePair = (content: string, offset: number): boolean =>
  (content.codePointAt(offset - 1) ?? 0) > 0xffff;

const snapInclusiveStart = (content: string, offset: number): number =>
  splitsSurrogatePair(content, offset) ? offset - 1 : offset;

/**
 * Exclusive end: do not sit between a surrogate pair. Shrink to keep the window
 * within `chunkSize`; extend only when the window is a single high surrogate so
 * `chunkSize = 1` still advances.
 */
const snapExclusiveEnd = (content: string, offset: number, end: number): number => {
  if (end <= offset || end >= content.length) return end;
  if (!splitsSurrogatePair(content, end)) return end;
  return end - 1 > offset ? end - 1 : end + 1;
};

/** Last `overlap` UTF-16 units of `text`, snapped onto a code-point boundary. */
export const sliceUtf16Overlap = (text: string, overlap: number): string => {
  if (overlap <= 0 || text.length === 0) return '';
  return text.slice(snapInclusiveStart(text, Math.max(0, text.length - overlap)));
};

/** Sliding windows with constant auxiliary memory, including line tracking. */
export function* iterateCharacterChunks(
  content: string,
  startLine: number,
  endLine: number,
  chunkSize = 1200,
  overlap = 120,
): Generator<Chunk> {
  if (
    !Number.isSafeInteger(chunkSize) ||
    chunkSize < 1 ||
    !Number.isSafeInteger(overlap) ||
    overlap < 0
  )
    throw new Error('Invalid character chunk size or overlap');
  if (content.length <= chunkSize) {
    yield {
      text: content,
      chunkIndex: 0,
      startOffset: 0,
      endOffset: content.length,
      startLine,
      endLine,
    };
    return;
  }
  let offset = 0;
  let previousEnd = 0;
  let chunkIndex = 0;
  let relativeStart = 0;
  let relativeEnd = 0;
  let nextStartNewline = content.indexOf('\n');
  let nextEndNewline = nextStartNewline;
  while (previousEnd < content.length) {
    const end = snapExclusiveEnd(content, offset, Math.min(offset + chunkSize, content.length));
    // If the next pair cannot fit alongside the overlap, retry without the overlap.
    if (end <= previousEnd) {
      offset = previousEnd;
      continue;
    }
    previousEnd = end;
    while (nextStartNewline >= 0 && nextStartNewline < offset) {
      relativeStart++;
      nextStartNewline = content.indexOf('\n', nextStartNewline + 1);
    }
    while (nextEndNewline >= 0 && nextEndNewline < end - 1) {
      relativeEnd++;
      nextEndNewline = content.indexOf('\n', nextEndNewline + 1);
    }
    yield {
      text: content.slice(offset, end),
      chunkIndex: chunkIndex++,
      startOffset: offset,
      endOffset: end,
      startLine: startLine + relativeStart,
      endLine: startLine + relativeEnd,
    };
    const next = snapInclusiveStart(content, end - overlap);
    offset = next > offset ? next : end;
  }
}

/** Compatibility API for callers that need all chunks. */
export const characterChunk = (
  content: string,
  startLine: number,
  endLine: number,
  chunkSize = 1200,
  overlap = 120,
): Chunk[] => {
  if (content.length <= chunkSize)
    return [
      {
        text: content,
        chunkIndex: 0,
        startOffset: 0,
        endOffset: content.length,
        startLine,
        endLine,
      },
    ];
  return [...iterateCharacterChunks(content, startLine, endLine, chunkSize, overlap)];
};
