/**
 * Markdown Processor
 *
 * Extracts structure from .md files using regex (no tree-sitter dependency).
 * Creates Section nodes for headings with hierarchy, and IMPORTS edges for
 * cross-file links.
 */

import { DOCUMENTATION_LINK_REASON } from '../graph/edge-reasons.js';
import path from 'node:path';
import { generateId } from '../../lib/utils.js';
import { toZeroBasedLine } from './utils/line-base.js';
import { isIndexedDocumentationPath } from './utils/documentation-path.js';
import { EdgeConfidence } from 'gitnexus-shared';
import type { GraphNode } from 'gitnexus-shared';
import { KnowledgeGraph } from '../graph/types.js';

const HEADING_RE = /^(#{1,6})\s+(.+)$/;
const HTML_RAW_CLOSE_RE = /<\/(?:pre|script|style|textarea)>/i;
const LINK_RE = /\[([^\]]*)\]\(([^)]+)\)/g;

const HTML_RAW_TAGS = new Set(['pre', 'script', 'style', 'textarea']);
const HTML_BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'base',
  'basefont',
  'blockquote',
  'body',
  'caption',
  'center',
  'col',
  'colgroup',
  'dd',
  'details',
  'dialog',
  'dir',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'frame',
  'frameset',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'head',
  'header',
  'hr',
  'html',
  'iframe',
  'legend',
  'li',
  'link',
  'main',
  'menu',
  'menuitem',
  'nav',
  'noframes',
  'ol',
  'optgroup',
  'option',
  'p',
  'param',
  'search',
  'section',
  'summary',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'title',
  'tr',
  'track',
  'ul',
]);

type HtmlBlockEnd = 'raw' | '-->' | '?>' | '>' | ']]>' | 'blank';

interface FenceState {
  char: '`' | '~';
  len: number;
  containerIndent: number;
}

interface HtmlBlockState {
  end: HtmlBlockEnd;
  containerIndent: number;
}

interface HeadingScanState {
  listIndents: number[];
  lastListItemEmpty: boolean;
  inParagraph: boolean;
  fence: FenceState | null;
  htmlBlock: HtmlBlockState | null;
}

const UNQUOTED_ATTR_STOP = new Set([' ', '\t', '"', "'", '=', '<', '>', '`']);

function isSpaceTabOrEnd(ch: string | undefined): boolean {
  return ch === undefined || ch === ' ' || ch === '\t';
}

function isBlankOrSpaces(text: string): boolean {
  for (const ch of text) {
    if (ch !== ' ' && ch !== '\t') return false;
  }
  return true;
}

function isAsciiLetter(ch: string | undefined): boolean {
  if (!ch) return false;
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

function isAsciiAlphaNum(ch: string | undefined): boolean {
  if (!ch) return false;
  return isAsciiLetter(ch) || (ch >= '0' && ch <= '9');
}

/** Measure leading space/tab indentation in CommonMark columns (tab stop = 4). */
function measureIndent(text: string, startCol = 0): { indent: number; rest: string } {
  let col = startCol;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === ' ') {
      col += 1;
      i += 1;
    } else if (ch === '\t') {
      col += 4 - (col % 4);
      i += 1;
    } else {
      break;
    }
  }
  return { indent: col - startCol, rest: text.slice(i) };
}

function parseFenceMarker(text: string): { char: '`' | '~'; len: number; rest: string } | null {
  const ch = text[0];
  if (ch !== '`' && ch !== '~') return null;
  let len = 1;
  while (text[len] === ch) len++;
  if (len < 3) return null;
  return { char: ch, len, rest: text.slice(len) };
}

function isThematicBreak(text: string): boolean {
  const ch = text[0];
  if (ch !== '-' && ch !== '*' && ch !== '_') return false;
  let count = 0;
  for (const c of text) {
    if (c === ch) count++;
    else if (c !== ' ' && c !== '\t') return false;
  }
  return count >= 3;
}

function parseListMarkerLen(text: string): number {
  const first = text[0];
  if (first === '-' || first === '+' || first === '*') {
    return isSpaceTabOrEnd(text[1]) ? 1 : 0;
  }
  let i = 0;
  while (i < text.length && i < 9 && text[i] >= '0' && text[i] <= '9') i++;
  if (i === 0) return 0;
  const delim = text[i];
  return (delim === '.' || delim === ')') && isSpaceTabOrEnd(text[i + 1]) ? i + 1 : 0;
}

function readTagName(
  text: string,
  start: number,
  allowHyphen: boolean,
): { name: string; end: number } | null {
  if (!isAsciiLetter(text[start])) return null;
  let i = start + 1;
  while (i < text.length && (isAsciiAlphaNum(text[i]) || (allowHyphen && text[i] === '-'))) {
    i++;
  }
  return { name: text.slice(start, i).toLowerCase(), end: i };
}

function skipSpacesTabs(text: string, pos: number): number {
  let i = pos;
  while (text[i] === ' ' || text[i] === '\t') i++;
  return i;
}

function skipQuotedValue(text: string, pos: number, quote: string): number {
  const close = text.indexOf(quote, pos + 1);
  return close === -1 ? -1 : close + 1;
}

function skipAttrValue(text: string, pos: number): number {
  const ch = text[pos];
  if (ch === '"' || ch === "'") return skipQuotedValue(text, pos, ch);
  let i = pos;
  while (i < text.length && !UNQUOTED_ATTR_STOP.has(text[i])) i++;
  return i > pos ? i : -1;
}

function isAttrNameStart(ch: string | undefined): boolean {
  return isAsciiLetter(ch) || ch === '_' || ch === ':';
}

function isAttrNameChar(ch: string | undefined): boolean {
  return isAsciiAlphaNum(ch) || ch === '_' || ch === '.' || ch === ':' || ch === '-';
}

function advanceHtmlAttr(text: string, pos: number): number {
  if (!isAttrNameStart(text[pos])) return -1;
  let i = pos + 1;
  while (isAttrNameChar(text[i])) i++;
  const eqPos = skipSpacesTabs(text, i);
  if (text[eqPos] !== '=') return i;
  const valStart = skipSpacesTabs(text, eqPos + 1);
  return skipAttrValue(text, valStart);
}

function matchType7CloseTag(text: string): boolean {
  const tag = readTagName(text, 2, true);
  if (!tag) return false;
  const endPos = skipSpacesTabs(text, tag.end);
  return text[endPos] === '>' && isBlankOrSpaces(text.slice(endPos + 1));
}

function matchType7OpenTag(text: string): boolean {
  const tag = readTagName(text, 1, true);
  if (!tag || HTML_RAW_TAGS.has(tag.name)) return false;
  let i = tag.end;
  while (i < text.length) {
    const next = skipSpacesTabs(text, i);
    const ch = text[next];
    if (ch === '>') return isBlankOrSpaces(text.slice(next + 1));
    if (ch === '/' && text[next + 1] === '>') return isBlankOrSpaces(text.slice(next + 2));
    if (next === i) return false;
    i = advanceHtmlAttr(text, next);
    if (i === -1) return false;
  }
  return false;
}

function matchSpecialHtmlStart(text: string): HtmlBlockEnd | null {
  if (text.startsWith('<!--')) return '-->';
  if (text.startsWith('<?')) return '?>';
  if (text.startsWith('<![CDATA[')) return ']]>';
  if (text.startsWith('<!') && isAsciiLetter(text[2])) return '>';
  return null;
}

function matchTagHtmlStart(text: string): HtmlBlockEnd | null {
  const isClosing = text.startsWith('</');
  const tag = readTagName(text, isClosing ? 2 : 1, false);
  if (!tag) return null;
  const after = text[tag.end];
  const isRawBoundary = isSpaceTabOrEnd(after) || after === '>';
  if (!isClosing && HTML_RAW_TAGS.has(tag.name) && isRawBoundary) {
    return 'raw';
  }
  const isBlockBoundary = isRawBoundary || (after === '/' && text[tag.end + 1] === '>');
  return HTML_BLOCK_TAGS.has(tag.name) && isBlockBoundary ? 'blank' : null;
}

/** Match CommonMark §4.6 HTML block Types 1–7 and return the closing mode. */
function matchHtmlBlockStart(text: string, allowType7: boolean): HtmlBlockEnd | null {
  if (!text.startsWith('<')) return null;
  const special = matchSpecialHtmlStart(text);
  if (special) return special;
  const tagged = matchTagHtmlStart(text);
  if (tagged) return tagged;
  if (!allowType7) return null;
  const isType7 = text.startsWith('</') ? matchType7CloseTag(text) : matchType7OpenTag(text);
  return isType7 ? 'blank' : null;
}

function isHtmlBlockEnd(line: string, end: HtmlBlockEnd): boolean {
  if (end === 'blank') return false;
  if (end === 'raw') return HTML_RAW_CLOSE_RE.test(line);
  return line.includes(end);
}

function advanceFence(
  isBlank: boolean,
  lineIndent: number,
  lineRest: string,
  state: HeadingScanState,
): boolean {
  const fence = state.fence;
  if (!fence) return false;
  if (isBlank) return true;
  // CommonMark §5.2 / §4.5: fenced code blocks inside a list item do not
  // lazily continue; any non-blank line indented less than the enclosing
  // list item's content column ends the fence (and list item) first.
  if (fence.containerIndent > 0 && lineIndent < fence.containerIndent) {
    state.fence = null;
    return false;
  }
  // Closing fences may be indented 0..3 spaces relative to their container.
  const relIndent = lineIndent - fence.containerIndent;
  const close = relIndent <= 3 ? parseFenceMarker(lineRest) : null;
  if (close?.char === fence.char && close.len >= fence.len && isBlankOrSpaces(close.rest)) {
    state.fence = null;
  }
  return true;
}

function advanceHtmlBlock(
  line: string,
  isBlank: boolean,
  lineIndent: number,
  state: HeadingScanState,
): boolean {
  const html = state.htmlBlock;
  if (!html) return false;
  if (isBlank) {
    if (html.end === 'blank') state.htmlBlock = null;
    return true;
  }
  if (html.containerIndent > 0 && lineIndent < html.containerIndent) {
    state.htmlBlock = null;
    return false;
  }
  if (isHtmlBlockEnd(line, html.end)) {
    state.htmlBlock = null;
  }
  return true;
}

function popClosedLists(listIndents: number[], lineIndent: number): void {
  while (listIndents.length > 0 && lineIndent < (listIndents.at(-1) ?? 0)) {
    listIndents.pop();
  }
}

function stripListMarkers(
  lineIndent: number,
  lineRest: string,
  state: HeadingScanState,
): { containerIndent: number; curCol: number; curRest: string } {
  popClosedLists(state.listIndents, lineIndent);

  let containerIndent = state.listIndents.at(-1) ?? 0;
  let curCol = lineIndent;
  let curRest = lineRest;

  while (curCol - containerIndent <= 3 && !isThematicBreak(curRest)) {
    const markerLen = parseListMarkerLen(curRest);
    if (markerLen === 0) break;
    const afterMarkerCol = curCol + markerLen;
    const { indent: wsCols, rest: itemRest } = measureIndent(
      curRest.slice(markerLen),
      afterMarkerCol,
    );
    const isEmptyItem = itemRest.length === 0;
    const contentIndent =
      isEmptyItem || wsCols >= 5 ? afterMarkerCol + 1 : afterMarkerCol + wsCols;
    state.listIndents.push(contentIndent);
    containerIndent = contentIndent;
    state.inParagraph = false;
    if (isEmptyItem) {
      state.lastListItemEmpty = true;
      return { containerIndent, curCol: contentIndent, curRest: '' };
    }
    curCol = afterMarkerCol + wsCols;
    curRest = itemRest;
  }

  return { containerIndent, curCol, curRest };
}

function tryOpenBlock(
  curCol: number,
  containerIndent: number,
  curRest: string,
  state: HeadingScanState,
): boolean {
  if (curCol - containerIndent > 3) return false;

  if (isThematicBreak(curRest)) {
    state.inParagraph = false;
    return true;
  }

  const htmlEnd = matchHtmlBlockStart(curRest, !state.inParagraph);
  if (htmlEnd) {
    if (htmlEnd === 'blank' || !isHtmlBlockEnd(curRest, htmlEnd)) {
      state.htmlBlock = { end: htmlEnd, containerIndent };
    }
    state.inParagraph = false;
    return true;
  }

  const openFence = parseFenceMarker(curRest);
  if (openFence && (openFence.char === '~' || !openFence.rest.includes('`'))) {
    // CommonMark §4.5: backtick fence info strings cannot contain backticks
    // (also prevents inline code spans like ```code``` from opening a fence).
    state.fence = { char: openFence.char, len: openFence.len, containerIndent };
    state.inParagraph = false;
    return true;
  }

  return false;
}

function handleBlankLine(state: HeadingScanState): void {
  if (state.lastListItemEmpty && state.listIndents.length > 0) {
    state.listIndents.pop();
    state.lastListItemEmpty = false;
  }
  state.inParagraph = false;
}

function extractMarkdownHeadings(
  lines: string[],
): { level: number; heading: string; lineNum: number }[] {
  const headings: { level: number; heading: string; lineNum: number }[] = [];
  const state: HeadingScanState = {
    listIndents: [],
    lastListItemEmpty: false,
    inParagraph: false,
    fence: null,
    htmlBlock: null,
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const isBlank = line.trim() === '';
    const { indent: lineIndent, rest: lineRest } = measureIndent(line);

    if (advanceFence(isBlank, lineIndent, lineRest, state)) continue;
    if (advanceHtmlBlock(line, isBlank, lineIndent, state)) continue;
    if (isBlank) {
      handleBlankLine(state);
      continue;
    }

    state.lastListItemEmpty = false;
    const { containerIndent, curCol, curRest } = stripListMarkers(lineIndent, lineRest, state);
    if (curRest.length === 0 || tryOpenBlock(curCol, containerIndent, curRest, state)) continue;

    const match = HEADING_RE.exec(line);
    if (!match) {
      if (curCol - containerIndent <= 3) {
        state.inParagraph = true;
      }
      continue;
    }

    state.inParagraph = false;
    headings.push({
      level: match[1].length,
      heading: match[2].trim(),
      lineNum: i + 1, // 1-indexed
    });
  }

  return headings;
}

interface MdFile {
  path: string;
  content: string;
}

export const processMarkdown = (
  graph: KnowledgeGraph,
  files: MdFile[],
  allPathSet: ReadonlySet<string>,
): { sections: number; links: number } => {
  let totalSections = 0;
  let totalLinks = 0;

  for (const file of files) {
    if (!isIndexedDocumentationPath(file.path)) continue;

    const fileNodeId = generateId('File', file.path);
    // Skip if file node doesn't exist (shouldn't happen, structure-processor creates it)
    if (!graph.getNode(fileNodeId)) continue;

    // Normalize CRLF/CR to LF before splitting so that line-end agnostic
    // markdown files (Windows-authored, mixed) yield correct headings.
    // Without this, splitting on `\n` alone leaves `## Heading\r` on each line;
    // `$` in HEADING_RE only matches at end-of-string, while `.+` stops before
    // the trailing `\r`, so the line never matches as a heading.
    const lines = file.content.split(/\r\n|\r|\n/);

    // --- Extract headings and build hierarchy ---
    // First pass: collect all heading positions so we can compute endLine spans
    const headings = extractMarkdownHeadings(lines);

    // Second pass: create nodes with proper endLine spans
    const sectionStack: { level: number; id: string }[] = [];

    for (let h = 0; h < headings.length; h++) {
      const { level, heading, lineNum } = headings[h];

      // endLine = line before next heading at same or higher level, or EOF
      let endLine = lines.length;
      for (let j = h + 1; j < headings.length; j++) {
        if (headings[j].level <= level) {
          endLine = headings[j].lineNum - 1;
          break;
        }
      }

      const sectionId = generateId('Section', `${file.path}:L${lineNum}:${heading}`);

      const node: GraphNode = {
        id: sectionId,
        label: 'Section',
        properties: {
          name: heading,
          filePath: file.path,
          startLine: toZeroBasedLine(lineNum),
          endLine: toZeroBasedLine(endLine),
          level,
          description: `h${level}`,
        },
      };
      graph.addNode(node);
      totalSections++;

      // Find parent: pop stack until we find a level strictly less than current
      while (sectionStack.length > 0 && sectionStack[sectionStack.length - 1].level >= level) {
        sectionStack.pop();
      }

      const parentId =
        sectionStack.length > 0 ? sectionStack[sectionStack.length - 1].id : fileNodeId;

      graph.addRelationship({
        id: generateId('CONTAINS', `${parentId}->${sectionId}`),
        type: 'CONTAINS',
        sourceId: parentId,
        targetId: sectionId,
        confidence: EdgeConfidence.markdownHeading,
        reason: 'markdown-heading',
      });

      sectionStack.push({ level, id: sectionId });
    }

    // --- Extract links to other files in the repo ---
    const fileDir = path.dirname(file.path);
    const seenLinks = new Set<string>();
    let linkMatch: RegExpExecArray | null;
    LINK_RE.lastIndex = 0;

    while ((linkMatch = LINK_RE.exec(file.content)) !== null) {
      const href = linkMatch[2];

      // Skip external URLs, anchors, and mailto
      if (
        href.startsWith('http://') ||
        href.startsWith('https://') ||
        href.startsWith('#') ||
        href.startsWith('mailto:')
      ) {
        continue;
      }

      // Strip anchor fragments from local links
      const cleanHref = href.split('#')[0];
      if (!cleanHref) continue;

      // Resolve relative to the file's directory, then normalize
      const resolved = path.posix.normalize(path.posix.join(fileDir, cleanHref));

      if (allPathSet.has(resolved)) {
        const targetFileId = generateId('File', resolved);

        // Skip if target file node doesn't exist
        if (!graph.getNode(targetFileId)) continue;

        // Dedup: skip if we've already linked this file pair
        const linkKey = `${fileNodeId}->${targetFileId}`;
        if (seenLinks.has(linkKey)) continue;
        seenLinks.add(linkKey);

        const relId = generateId('IMPORTS', linkKey);

        graph.addRelationship({
          id: relId,
          type: 'IMPORTS',
          sourceId: fileNodeId,
          targetId: targetFileId,
          confidence: EdgeConfidence.markdownLink,
          reason: DOCUMENTATION_LINK_REASON,
        });
        totalLinks++;
      }
    }
  }

  return { sections: totalSections, links: totalLinks };
};
