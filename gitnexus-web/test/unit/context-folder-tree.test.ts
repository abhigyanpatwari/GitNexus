import { describe, expect, it, vi } from 'vitest';
import { getFolderTree } from '../../src/core/llm/context-builder';

const treeOf = (paths: string[], maxDepth?: number) =>
  getFolderTree(async () => paths.map((path) => ({ path })), maxDepth);
const files = (folder: string, count: number) =>
  Array.from({ length: count }, (_, i) => `${folder}some-module-${i}.ts`);

describe('folder tree of the system prompt', () => {
  it('lists every file of a small project', async () => {
    expect(await treeOf(['src/core/a.ts', 'src/b.ts', 'README.md'])).toBe(
      ['src/', '  core/', '    a.ts', '  b.ts', 'README.md'].join('\n'),
    );
  });

  it('shows as many folder levels as fit and counts the files below them', async () => {
    const paths = [...files('src/core/deep/', 2_000), ...files('src/web/', 20), 'README.md'];

    const tree = await treeOf(paths);

    expect(tree.length).toBeLessThanOrEqual(30_000);
    expect(tree).toContain('  core/\n    deep/ (2000 files)\n');
    expect(tree).toContain('  web/\n    some-module-0.ts\n');
    expect(tree).toContain('README.md');
  });

  it('collapses the top folders when nothing more fits', async () => {
    expect(await treeOf([...files('src/', 2_000), ...files('test/', 1_500)])).toBe(
      'src/ (2000 files)\ntest/ (1500 files)',
    );
  });

  it('keeps an exact fit even when the collapsed folder count would overflow', async () => {
    const name = 'x'.repeat(29_991);
    expect(await treeOf(['src/a', name])).toBe(`src/\n  a\n${name}`);
  });

  it.each([-1, -Infinity, NaN])('shows the root for a depth of %s', async (depth) => {
    expect(await treeOf(['src/a', 'src/sub/b', 'README.md'], depth)).toBe(
      'src/ (2 files)\nREADME.md',
    );
  });

  it('counts files below the requested depth without listing them', async () => {
    expect(await treeOf(['src/a', 'src/sub/b', 'src/sub/deep/c'], 1)).toBe(
      'src/\n  sub/ (2 files)\n  a',
    );
  });

  it('collapses an oversized tree even with unlimited depth', async () => {
    expect(await treeOf(files('src/core/', 2_000), Infinity)).toBe('src/\n  core/ (2000 files)');
  });

  it('sorts the root once and skips files inside collapsed folders', async () => {
    const paths = files('', 2_000);
    const compare = vi.spyOn(String.prototype, 'localeCompare');
    try {
      await treeOf(paths, 0);
      const oneSort = compare.mock.calls.length;
      compare.mockClear();
      await treeOf(paths);
      expect(compare).toHaveBeenCalledTimes(oneSort);

      compare.mockClear();
      await treeOf(files('src/', 2_000));
      expect(compare).not.toHaveBeenCalled();
    } finally {
      compare.mockRestore();
    }
  });

  it('counts omitted root entries even when a filename contains a newline', async () => {
    expect(await treeOf(['a\nb.ts', 'z'.repeat(30_000)])).toBe('a\nb.ts\n... (1 more)');
  });

  it('cuts a root folder that is too long on its own and says so', async () => {
    const tree = await treeOf(files('', 5_000));
    const lines = tree.split('\n');

    expect(tree.length).toBeLessThanOrEqual(30_000);
    expect(lines.at(-2)).toMatch(/^some-module-\d+\.ts$/);
    expect(lines.at(-1)).toBe(`... (${5_000 - (lines.length - 1)} more)`);
  });

  it.each([1, 2, 3, 5, 8, 13])('counts the last line as well with names of +%i', async (extra) => {
    const paths = files('', 5_000).map((path) => path + 'x'.repeat(extra));

    expect((await treeOf(paths)).length).toBeLessThanOrEqual(30_000);
  });
});
