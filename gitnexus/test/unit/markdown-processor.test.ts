import { describe, it, expect } from 'vitest';
import { processMarkdown } from '../../src/core/ingestion/markdown-processor.js';
import { createKnowledgeGraph } from '../../src/core/graph/graph.js';
import { generateId } from '../../src/lib/utils.js';
import type { GraphNode } from 'gitnexus-shared';
import type { KnowledgeGraph } from '../../src/core/graph/types.js';

function getSections(graph: KnowledgeGraph, filePath: string): GraphNode[] {
  return [...graph.iterNodes()]
    .filter((n) => n.label === 'Section' && n.properties.filePath === filePath)
    .sort(
      (a, b) =>
        ((a.properties.startLine as number | undefined) ?? 0) -
        ((b.properties.startLine as number | undefined) ?? 0),
    );
}

function setupGraph(filePath: string): KnowledgeGraph {
  const graph = createKnowledgeGraph();
  graph.addNode({
    id: generateId('File', filePath),
    label: 'File',
    properties: { name: filePath, filePath },
  });
  return graph;
}

describe('markdown-processor fenced code blocks', () => {
  it('ignores # comments inside backtick code fences and preserves CONTAINS hierarchy', () => {
    const filePath = 'README.md';
    const graph = setupGraph(filePath);
    const content = [
      '# Project',
      '## Quick start',
      '```bash',
      '# Run from your repository root',
      'npx gitnexus analyze',
      '',
      '# Connect your editors once',
      'npx gitnexus setup',
      '```',
      '## What you can do',
      'Details.',
      '',
    ].join('\n');

    const stats = processMarkdown(graph, [{ path: filePath, content }], new Set([filePath]));

    expect(stats.sections).toBe(3);
    const sections = getSections(graph, filePath);
    expect(sections.map((s) => s.properties.name)).toEqual([
      'Project',
      'Quick start',
      'What you can do',
    ]);
    // Quick start spans through line 9 (0-based 8), right before "## What you can do"
    expect(sections[1]!.properties.endLine).toBe(8);

    // Both H2 sections remain CONTAINS-children of "# Project"
    const contains = [...graph.iterRelationshipsByType('CONTAINS')];
    expect(
      contains.some((r) => r.sourceId === sections[0]!.id && r.targetId === sections[1]!.id),
    ).toBe(true);
    expect(
      contains.some((r) => r.sourceId === sections[0]!.id && r.targetId === sections[2]!.id),
    ).toBe(true);
  });

  it('handles tilde fences, longer nested backtick fences, and inline backtick spans', () => {
    const filePath = 'guide.md';
    const graph = setupGraph(filePath);
    const content = [
      '# Guide',
      '~~~python',
      '# not a heading',
      '~~~',
      '````markdown',
      '```bash',
      '# still inside outer 4-backtick fence',
      '```',
      '## also inside outer fence',
      '````',
      '```inline code```',
      '## Real Heading',
      '',
    ].join('\n');

    const stats = processMarkdown(graph, [{ path: filePath, content }], new Set([filePath]));

    expect(stats.sections).toBe(2);
    expect(getSections(graph, filePath).map((s) => s.properties.name)).toEqual([
      'Guide',
      'Real Heading',
    ]);
  });

  it('does not treat fence markers inside HTML comments or <pre> blocks as fence openers', () => {
    const filePath = 'html.md';
    const graph = setupGraph(filePath);
    const content = [
      '# Top',
      '<!--',
      '```',
      '-->',
      '',
      '## After comment',
      '<pre>',
      '```',
      '</pre>',
      '',
      '## After pre',
      '',
    ].join('\n');

    const stats = processMarkdown(graph, [{ path: filePath, content }], new Set([filePath]));

    expect(stats.sections).toBe(3);
    expect(getSections(graph, filePath).map((s) => s.properties.name)).toEqual([
      'Top',
      'After comment',
      'After pre',
    ]);
  });

  it('ends an unclosed indented list fence when the enclosing list ends', () => {
    const filePath = 'list.md';
    const graph = setupGraph(filePath);
    const content = [
      '# Doc',
      '- Example',
      '  ```',
      '  # comment inside list code block',
      '',
      '  # still inside list code block',
      '',
      '# Next section',
      '',
    ].join('\n');

    const stats = processMarkdown(graph, [{ path: filePath, content }], new Set([filePath]));

    expect(stats.sections).toBe(2);
    expect(getSections(graph, filePath).map((s) => s.properties.name)).toEqual([
      'Doc',
      'Next section',
    ]);
  });

  it('keeps unclosed top-level indented fences open across blank lines', () => {
    const filePath = 'top-indented.md';
    const graph = setupGraph(filePath);
    const content = [
      '# Doc',
      '  ```',
      '  # comment',
      '',
      '# example',
      '',
    ].join('\n');

    const stats = processMarkdown(graph, [{ path: filePath, content }], new Set([filePath]));

    expect(stats.sections).toBe(1);
    expect(getSections(graph, filePath).map((s) => s.properties.name)).toEqual(['Doc']);
  });

  it('does not close a top-level indented fence with a marker indented 4+ spaces', () => {
    const filePath = 'close-indent.md';
    const graph = setupGraph(filePath);
    const content = [
      '# Doc',
      '  ```',
      '    ```',
      '# still inside fence',
      '```',
      '## Real Heading',
      '',
    ].join('\n');

    const stats = processMarkdown(graph, [{ path: filePath, content }], new Set([filePath]));

    expect(stats.sections).toBe(2);
    expect(getSections(graph, filePath).map((s) => s.properties.name)).toEqual([
      'Doc',
      'Real Heading',
    ]);
  });

  it('closes a list-indented fence on an unindented marker and opens a new top-level fence', () => {
    const filePath = 'list-boundary.md';
    const graph = setupGraph(filePath);
    const content = [
      '- item',
      '  ```',
      '  code',
      '```',
      '# code',
      '```',
      '# Actual',
      '',
    ].join('\n');

    const stats = processMarkdown(graph, [{ path: filePath, content }], new Set([filePath]));

    expect(stats.sections).toBe(1);
    expect(getSections(graph, filePath).map((s) => s.properties.name)).toEqual(['Actual']);
  });

  it('ignores fence markers inside standard and custom HTML blocks', () => {
    const filePath = 'html-blocks.md';
    const graph = setupGraph(filePath);
    const content = [
      '# Top',
      '<div>',
      '```',
      '</div>',
      '',
      '## After div',
      '<script>',
      '```',
      '</script>',
      '## After script',
      '<custom-widget data-kind="demo">',
      '```',
      '</custom-widget>',
      '',
      '## After custom widget',
      '</script>',
      '```',
      '',
      '## After raw close tag',
      '    indented code line',
      '<widget>',
      '```',
      '',
      '## After indented code widget',
      '',
    ].join('\n');

    const stats = processMarkdown(graph, [{ path: filePath, content }], new Set([filePath]));

    expect(stats.sections).toBe(6);
    expect(getSections(graph, filePath).map((s) => s.properties.name)).toEqual([
      'Top',
      'After div',
      'After script',
      'After custom widget',
      'After raw close tag',
      'After indented code widget',
    ]);
  });
});
