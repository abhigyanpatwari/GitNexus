import { describe, it, expect } from 'vitest';
import { processMarkdown } from '../../src/core/ingestion/markdown-processor.js';
import { createKnowledgeGraph } from '../../src/core/graph/graph.js';
import { generateId } from '../../src/lib/utils.js';

function analyzeMarkdown(filePath: string, content: string) {
  const graph = createKnowledgeGraph();
  graph.addNode({
    id: generateId('File', filePath),
    label: 'File',
    properties: { name: filePath, filePath },
  });
  const stats = processMarkdown(graph, [{ path: filePath, content }], new Set([filePath]));
  const sections = [...graph.iterNodes()]
    .filter((node) => node.label === 'Section' && node.properties.filePath === filePath)
    .sort((a, b) => Number(a.properties.startLine ?? 0) - Number(b.properties.startLine ?? 0));
  return { stats, graph, sections };
}

describe('markdown-processor fenced code blocks', () => {
  it('ignores # comments inside backtick code fences and preserves CONTAINS hierarchy', () => {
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

    const { stats, graph, sections } = analyzeMarkdown('README.md', content);

    expect(stats.sections).toBe(3);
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

    const { stats, sections } = analyzeMarkdown('guide.md', content);

    expect(stats.sections).toBe(2);
    expect(sections.map((s) => s.properties.name)).toEqual(['Guide', 'Real Heading']);
  });

  it('does not treat fence markers inside HTML comments or <pre> blocks as fence openers', () => {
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

    const { stats, sections } = analyzeMarkdown('html.md', content);

    expect(stats.sections).toBe(3);
    expect(sections.map((s) => s.properties.name)).toEqual(['Top', 'After comment', 'After pre']);
  });

  it('ends an unclosed indented list fence when the enclosing list ends', () => {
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

    const { stats, sections } = analyzeMarkdown('list.md', content);

    expect(stats.sections).toBe(2);
    expect(sections.map((s) => s.properties.name)).toEqual(['Doc', 'Next section']);
  });

  it('keeps unclosed top-level indented fences open across blank lines', () => {
    const content = ['# Doc', '  ```', '  # comment', '', '# example', ''].join('\n');

    const { stats, sections } = analyzeMarkdown('top-indented.md', content);

    expect(stats.sections).toBe(1);
    expect(sections.map((s) => s.properties.name)).toEqual(['Doc']);
  });

  it('does not close a top-level indented fence with a marker indented 4+ spaces', () => {
    const content = [
      '# Doc',
      '  ```',
      '    ```',
      '# still inside fence',
      '```',
      '## Real Heading',
      '',
    ].join('\n');

    const { stats, sections } = analyzeMarkdown('close-indent.md', content);

    expect(stats.sections).toBe(2);
    expect(sections.map((s) => s.properties.name)).toEqual(['Doc', 'Real Heading']);
  });

  it('closes a list-indented fence on an unindented marker and opens a new top-level fence', () => {
    const content = ['- item', '  ```', '  code', '```', '# code', '```', '# Actual', ''].join(
      '\n',
    );

    const { stats, sections } = analyzeMarkdown('list-boundary.md', content);

    expect(stats.sections).toBe(1);
    expect(sections.map((s) => s.properties.name)).toEqual(['Actual']);
  });

  it('preserves list state across lazy paragraph continuations before a list fence', () => {
    const content = ['- item', 'lazy continuation', '  ```', '  code', '# Next', ''].join('\n');

    const { stats, sections } = analyzeMarkdown('lazy-list.md', content);

    expect(stats.sections).toBe(1);
    expect(sections.map((s) => s.properties.name)).toEqual(['Next']);
  });

  it('ends paragraph state at a Setext heading underline before a Type 7 HTML block', () => {
    const content = ['Title', '===', '<widget>', '```', '', '# Next', ''].join('\n');

    const { stats, sections } = analyzeMarkdown('setext-html.md', content);

    expect(stats.sections).toBe(1);
    expect(sections.map((s) => s.properties.name)).toEqual(['Next']);
  });

  it('ignores fence markers inside standard and custom HTML blocks', () => {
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

    const { stats, sections } = analyzeMarkdown('html-blocks.md', content);

    expect(stats.sections).toBe(6);
    expect(sections.map((s) => s.properties.name)).toEqual([
      'Top',
      'After div',
      'After script',
      'After custom widget',
      'After raw close tag',
      'After indented code widget',
    ]);
  });
});
