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
const FENCE_OPEN_RE = /^(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^(`{3,}|~{3,})[ \t]*$/;
const HTML_COMMENT_OPEN_RE = /^<!--/;
const HTML_COMMENT_CLOSE_RE = /-->/;
const HTML_PRE_OPEN_RE = /^<pre(?:\s|>|$)/i;
const HTML_PRE_CLOSE_RE = /<\/pre>/i;
const THEMATIC_BREAK_RE = /^([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const LIST_MARKER_RE = /^([-+*]|\d{1,9}[.)])(?:[ \t]+|$)/;
const LINK_RE = /\[([^\]]*)\]\(([^)]+)\)/g;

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
    const headings: { level: number; heading: string; lineNum: number }[] = [];
    const listIndents: number[] = [];
    let lastListItemEmpty = false;
    let fenceChar: '`' | '~' | null = null;
    let fenceLen = 0;
    let fenceContainerIndent = 0;
    let htmlCloseRe: RegExp | null = null;
    let htmlContainerIndent = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const isBlank = line.trim() === '';
      const { indent: lineIndent, rest: lineRest } = measureIndent(line);

      if (fenceChar !== null) {
        if (isBlank) continue;
        // CommonMark §5.2 / §4.5: fenced code blocks inside a list item do not
        // lazily continue; any non-blank line indented less than the enclosing
        // list item's content column ends the fence (and list item) first.
        if (fenceContainerIndent > 0 && lineIndent < fenceContainerIndent) {
          fenceChar = null;
          fenceLen = 0;
          fenceContainerIndent = 0;
        } else {
          // Closing fences may be indented 0..3 spaces relative to their container.
          const relIndent = lineIndent - fenceContainerIndent;
          const closeMatch = relIndent <= 3 ? FENCE_CLOSE_RE.exec(lineRest) : null;
          if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
            fenceChar = null;
            fenceLen = 0;
            fenceContainerIndent = 0;
          }
          continue;
        }
      }

      if (htmlCloseRe !== null) {
        if (isBlank) continue;
        if (htmlContainerIndent > 0 && lineIndent < htmlContainerIndent) {
          htmlCloseRe = null;
          htmlContainerIndent = 0;
        } else {
          if (htmlCloseRe.test(line)) {
            htmlCloseRe = null;
            htmlContainerIndent = 0;
          }
          continue;
        }
      }

      if (isBlank) {
        if (lastListItemEmpty && listIndents.length > 0) {
          listIndents.pop();
          lastListItemEmpty = false;
        }
        continue;
      }
      lastListItemEmpty = false;

      while (listIndents.length > 0 && lineIndent < listIndents[listIndents.length - 1]) {
        listIndents.pop();
      }

      let containerIndent = listIndents.length > 0 ? listIndents[listIndents.length - 1] : 0;
      let curCol = lineIndent;
      let curRest = lineRest;

      while (curCol - containerIndent <= 3 && !THEMATIC_BREAK_RE.test(curRest)) {
        const listMatch = LIST_MARKER_RE.exec(curRest);
        if (!listMatch) break;
        const marker = listMatch[1];
        const afterMarkerCol = curCol + marker.length;
        const { indent: wsCols, rest: itemRest } = measureIndent(
          curRest.slice(marker.length),
          afterMarkerCol,
        );
        const isEmptyItem = itemRest.length === 0;
        const contentIndent =
          isEmptyItem || wsCols >= 5 ? afterMarkerCol + 1 : afterMarkerCol + wsCols;
        listIndents.push(contentIndent);
        containerIndent = contentIndent;
        if (isEmptyItem) {
          lastListItemEmpty = true;
          curCol = contentIndent;
          curRest = '';
          break;
        }
        curCol = afterMarkerCol + wsCols;
        curRest = itemRest;
      }

      if (curRest.length === 0) continue;

      if (curCol - containerIndent <= 3) {
        if (HTML_COMMENT_OPEN_RE.test(curRest)) {
          if (!HTML_COMMENT_CLOSE_RE.test(curRest)) {
            htmlCloseRe = HTML_COMMENT_CLOSE_RE;
            htmlContainerIndent = containerIndent;
          }
          continue;
        }

        if (HTML_PRE_OPEN_RE.test(curRest)) {
          if (!HTML_PRE_CLOSE_RE.test(curRest)) {
            htmlCloseRe = HTML_PRE_CLOSE_RE;
            htmlContainerIndent = containerIndent;
          }
          continue;
        }

        const openMatch = FENCE_OPEN_RE.exec(curRest);
        if (openMatch) {
          const marker = openMatch[1];
          const info = openMatch[2];
          // CommonMark §4.5: backtick fence info strings cannot contain backticks
          // (also prevents inline code spans like ```code``` from opening a fence).
          if (marker[0] === '~' || !info.includes('`')) {
            fenceChar = marker[0] as '`' | '~';
            fenceLen = marker.length;
            fenceContainerIndent = containerIndent;
            continue;
          }
        }
      }

      const match = line.match(HEADING_RE);
      if (!match) continue;

      headings.push({
        level: match[1].length,
        heading: match[2].trim(),
        lineNum: i + 1, // 1-indexed
      });
    }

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
