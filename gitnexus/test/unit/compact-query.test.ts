import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatCompactQuery } from '../../src/cli/compact-query.js';

const root = path.resolve('example');
const fixture = {
  process_symbols: [
    { filePath: 'frame.ts', startLine: 1, name: 'FrameReader' },
    { filePath: 'frame.ts', startLine: 19, name: 'flushBuffer' },
    { name: 'missingPath' },
    { filePath: 'writer.ts', startLine: 0 },
  ],
  definitions: [
    { filePath: 'writer.ts', startLine: 9, name: 'Writer' },
    { filePath: 'reader.ts', name: 'read' },
    { filePath: 'other.ts', startLine: 12, name: 'other' },
    { filePath: 'types.ts' },
    { filePath: 'sixth.ts' },
  ],
};

describe('compact query pointers', () => {
  beforeEach(() => {
    vi.stubEnv('GITNEXUS_LANG', 'en');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('keeps the first hit in backend order, without double-converting lines', () => {
    expect(formatCompactQuery(fixture, root, 5, root)).toMatchInlineSnapshot(`
      "frame.ts:1 FrameReader
      writer.ts
      reader.ts read
      other.ts:12 other
      types.ts"
    `);
    expect(formatCompactQuery(fixture, root, 2, root)).toBe('frame.ts:1 FrameReader\nwriter.ts');
    expect(formatCompactQuery(fixture, root, 20, root)).toContain('sixth.ts');
  });

  it('localizes partial and empty previews in Simplified Chinese', () => {
    vi.stubEnv('GITNEXUS_LANG', 'zh-CN');
    expect(formatCompactQuery({ partial: true }, root, 5, root)).toBe(
      '结果不完整\n未找到文件位置。',
    );
  });

  it('collects no files at a zero cap even when called directly', () => {
    expect(formatCompactQuery(fixture, root, 0, root)).toBe('No file pointers found.');
  });

  it('distinguishes empty results from an unknown coordinate or missing name', () => {
    expect(formatCompactQuery({}, root, 5, root)).toBe('No file pointers found.');
    expect(formatCompactQuery({ definitions: [{ filePath: 'file.ts' }] }, root, 5, root)).toBe(
      'file.ts',
    );
  });

  it('renders usable paths inside and outside the selected repository', () => {
    const nested = path.join(root, 'nested');
    const outside = root + '-sibling';
    const file = path.join(root, 'frame.ts');
    expect(formatCompactQuery(fixture, root, 1, nested)).toBe(
      path.relative(nested, file) + ':1 FrameReader',
    );
    expect(formatCompactQuery(fixture, root, 1, outside)).toBe(file + ':1 FrameReader');
  });

  it('escapes terminal controls and line separators in paths and symbols', () => {
    const text = formatCompactQuery(
      { definitions: [{ filePath: 'a\nb.ts', name: 'x\r\x1b\u0085\u2028\u2029' }] },
      root,
      5,
      root,
    );
    expect(text).toBe('"a\\nb.ts" "x\\r\\u001b\\u0085\\u2028\\u2029"');
  });

  it('retains warning and freshness information even with no hits', () => {
    expect(
      formatCompactQuery(
        {
          partial: true,
          warning: 'Missing FTS',
          staleness: { status: 'behind', hint: 'Reindex' },
        },
        root,
        5,
        root,
      ),
    ).toBe('Partial results\nMissing FTS\nReindex\nNo file pointers found.');
  });
});
