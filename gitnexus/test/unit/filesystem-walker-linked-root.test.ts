import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  countScanCandidates,
  resolveGlobRoot,
  walkRepositoryPaths,
} from '../../src/core/ingestion/filesystem-walker.js';
import { loadRazorViewComponentConfig } from '../../src/core/ingestion/languages/csharp/razor-view-components.js';

// #4851: glob does not walk `**` into a symbolic link, so a scan started at a
// repository root reached through a Windows directory junction (or a symlinked
// root elsewhere) listed nothing, and analyze replaced the index with an empty
// one. A junction needs no admin rights on Windows; a directory symlink needs
// none on Linux or macOS.

let tempDir: string;
let realRoot: string;
let linkedRoot: string;

async function write(relativePath: string, content = 'export const x = 1;\n'): Promise<void> {
  const file = path.join(realRoot, relativePath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
}

const paths = (files: readonly { path: string }[]): string[] =>
  files.map((file) => file.path).sort();

beforeEach(async () => {
  vi.stubEnv('GITNEXUS_INCLUDE_DOT_DIRS', undefined);
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-linked-root-'));
  realRoot = path.join(tempDir, 'real', 'repo');
  linkedRoot = path.join(tempDir, 'linked-repo');
  await write('src/a.ts');
  await write('src/nested/b.ts');
  await write('.gitignore', 'scratch/\n');
  await write('scratch/out.ts');
  await fs.symlink(realRoot, linkedRoot, process.platform === 'win32' ? 'junction' : 'dir');
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(tempDir, { recursive: true, force: true });
});

describe('scanning a repository root that is a junction or symlink (#4851)', () => {
  it('the linked root really is a link', async () => {
    expect((await fs.lstat(linkedRoot)).isSymbolicLink()).toBe(true);
  });

  it('walks the same files through the link as from the real path', async () => {
    const fromReal = await walkRepositoryPaths(realRoot, undefined, { quiet: true });
    const fromLink = await walkRepositoryPaths(linkedRoot, undefined, { quiet: true });

    expect(paths(fromReal)).toEqual(['src/a.ts', 'src/nested/b.ts']);
    expect(paths(fromLink)).toEqual(paths(fromReal));
  });

  it('keeps the size of each file it walks through the link', async () => {
    const fromLink = await walkRepositoryPaths(linkedRoot, undefined, { quiet: true });
    const size = (await fs.stat(path.join(realRoot, 'src', 'a.ts'))).size;
    expect(fromLink.find((file) => file.path === 'src/a.ts')?.size).toBe(size);
  });

  it('walks a listed dot directory through the link, and tolerates one that is absent', async () => {
    await write('.tools/sub/c.ts');
    vi.stubEnv('GITNEXUS_INCLUDE_DOT_DIRS', '.tools,.absent');

    const fromLink = await walkRepositoryPaths(linkedRoot, undefined, {
      quiet: true,
      failOnEnumerationError: true,
    });

    expect(paths(fromLink)).toEqual(['.tools/sub/c.ts', 'src/a.ts', 'src/nested/b.ts']);
  });

  it('counts the same scan candidates through the link', async () => {
    await expect(countScanCandidates(linkedRoot, 100)).resolves.toBe(
      await countScanCandidates(realRoot, 100),
    );
    await expect(countScanCandidates(linkedRoot, 100)).resolves.toBe(2);
  });

  it('finds Razor views through the link', async () => {
    await write('Views/Home/Index.cshtml', '@await Component.InvokeAsync("Cart")\n');

    const { views } = await loadRazorViewComponentConfig(linkedRoot);

    expect([...views.keys()]).toEqual(['Views/Home/Index.cshtml']);
  });
});

describe('resolveGlobRoot', () => {
  it('resolves a link to the directory it points to', async () => {
    await expect(resolveGlobRoot(linkedRoot)).resolves.toBe(await fs.realpath(realRoot));
  });

  it('returns a path it cannot resolve unchanged', async () => {
    const missing = path.join(tempDir, 'missing');
    await expect(resolveGlobRoot(missing)).resolves.toBe(missing);
  });
});
