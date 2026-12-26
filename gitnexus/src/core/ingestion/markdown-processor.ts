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
const FENCE_OPEN_RE = /^([ ]{0,3})(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^([ ]*)(`{3,}|~{3,})[ \t]*$/;
const HTML_COMMENT_OPEN_RE = /^[ ]{0,3}<!--/;
const HTML_PRE_OPEN_RE = /^[ ]{0,3}<pre(?:\s|>|$)/i;
const HTML_PRE_CLOSE_RE = /<\/pre>/i;
const LINK_RE = /\[([^\]]*)\]\(([^)]+)\)/g;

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
    let fenceChar: '`' | '~' | null = null;
    let fenceLen = 0;
    let fenceIndent = 0;
    let sawBlankInFence = false;
    let inHtmlComment = false;
    let inPreBlock = false;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (fenceChar !== null) {
        const closeMatch = FENCE_CLOSE_RE.exec(line);
        if (
          closeMatch &&
          closeMatch[2][0] === fenceChar &&
          closeMatch[2].length >= fenceLen &&
          closeMatch[1].length <= fenceIndent + 3
        ) {
          fenceChar = null;
          fenceLen = 0;
          fenceIndent = 0;
          sawBlankInFence = false;
          continue;
        }
        if (fenceIndent > 0) {
          if (line.trim() === '') {
            sawBlankInFence = true;
            continue;
          }
          const indent = line.length - line.trimStart().length;
          if (sawBlankInFence && indent < fenceIndent) {
            // An unclosed fence indented inside a list item ends when the list ends.
            fenceChar = null;
            fenceLen = 0;
            fenceIndent = 0;
            sawBlankInFence = false;
          } else {
            continue;
          }
        } else {
          continue;
        }
      }

      if (inHtmlComment) {
        if (line.includes('-->')) inHtmlComment = false;
        continue;
      }

      if (inPreBlock) {
        if (HTML_PRE_CLOSE_RE.test(line)) inPreBlock = false;
        continue;
      }

      if (HTML_COMMENT_OPEN_RE.test(line)) {
        if (!line.includes('-->')) inHtmlComment = true;
        continue;
      }

      if (HTML_PRE_OPEN_RE.test(line)) {
        if (!HTML_PRE_CLOSE_RE.test(line)) inPreBlock = true;
        continue;
      }

      const openMatch = FENCE_OPEN_RE.exec(line);
      if (openMatch) {
        const indent = openMatch[1].length;
        const marker = openMatch[2];
        const info = openMatch[3];
        // CommonMark: backtick fence info strings cannot contain backticks
        // (also prevents inline code spans like ```code``` from opening a fence).
        if (marker[0] === '~' || !info.includes('`')) {
          fenceChar = marker[0] as '`' | '~';
          fenceLen = marker.length;
          fenceIndent = indent;
          sawBlankInFence = false;
          continue;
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
