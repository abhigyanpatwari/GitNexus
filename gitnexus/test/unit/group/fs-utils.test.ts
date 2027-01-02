import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readSafe, readSafeBounded } from '../../../src/core/group/extractors/fs-utils.js';
import { findWorkspaceFiles } from '../../../src/core/group/extractors/workspace-files.js';
import { cleanupTempDir } from '../../helpers/test-db.js';

const tempDirs: string[] = [];
const isJavaFile = (name: string) => name.endsWith('.java');

describe('group extractor readSafe', () => {
  afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => cleanupTempDir(dir)));
  });

  it('follows the index coverage for hidden sources', async function respectsDotDirectories() {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-workspace-'));
    tempDirs.push(repo);
    await fs.mkdir(path.join(repo, 'src/.extra'), { recursive: true });
    await fs.mkdir(path.join(repo, '.hidden'));
    await fs.writeFile(path.join(repo, '.hidden/Widget.java'), '');
    await fs.writeFile(path.join(repo, 'src/.extra/Included.java'), '');
    await fs.writeFile(path.join(repo, 'src/.extra/.Hidden.java'), '');
    await fs.writeFile(path.join(repo, 'src/App.java'), '');
    await fs.writeFile(path.join(repo, '.gitnexusignore'), '!src/.extra/\n');
    try {
      vi.stubEnv('GITNEXUS_INCLUDE_DOT_DIRS', '');
      expect(await findWorkspaceFiles(repo, isJavaFile)).toEqual(['src/App.java']);
      vi.stubEnv('GITNEXUS_INCLUDE_DOT_DIRS', '.extra');
      expect((await findWorkspaceFiles(repo, isJavaFile)).sort()).toEqual([
        'src/.extra/Included.java',
        'src/App.java',
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses nested ignore rules and honours explicit inclusions of default exclusions', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-workspace-'));
    tempDirs.push(repo);
    await fs.mkdir(path.join(repo, 'src', 'scratch'), { recursive: true });
    await fs.mkdir(path.join(repo, 'build'));
    await fs.writeFile(path.join(repo, '.gitnexusignore'), '!build/\n');
    await fs.writeFile(path.join(repo, 'build/keep.ts'), '');
    await fs.writeFile(path.join(repo, 'src/.gitignore'), 'scratch/\n');
    await fs.writeFile(path.join(repo, 'src/scratch/skip.ts'), '');
    await fs.writeFile(path.join(repo, 'src/client.ts'), '');
    expect((await findWorkspaceFiles(repo, (name) => name.endsWith('.ts'))).sort()).toEqual([
      'build/keep.ts',
      'src/client.ts',
    ]);
  });

  it.skipIf(process.platform === 'win32').each(['symlink', 'link'] as const)(
    'loads scanner rules from a root .gitignore created with %s',
    async (method) => {
      const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-control-link-'));
      tempDirs.push(repo);
      const rules = path.join(repo, 'rules.txt');
      await fs.writeFile(rules, 'skip.ts\n');
      await fs[method](rules, path.join(repo, '.gitignore'));
      await fs.writeFile(path.join(repo, 'keep.ts'), '');
      await fs.writeFile(path.join(repo, 'skip.ts'), '');
      expect(await findWorkspaceFiles(repo, (name) => name.endsWith('.ts'))).toEqual(['keep.ts']);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'keeps in-repo source symlinks and skips directories, ignored and external targets',
    async () => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-workspace-links-'));
      tempDirs.push(root);
      const repo = path.join(root, 'repo');
      await fs.mkdir(repo);
      await fs.mkdir(path.join(repo, '..project'));
      await fs.writeFile(path.join(repo, '..project/source.txt'), 'class Config {}');
      await fs.writeFile(path.join(repo, '..project/.gitignore'), 'ignored.txt\n');
      await fs.writeFile(path.join(repo, '..project/ignored.txt'), 'ignored');
      await fs.mkdir(path.join(repo, 'project/env'), { recursive: true });
      await fs.writeFile(path.join(repo, 'project/env/pyvenv.cfg'), '');
      await fs.writeFile(path.join(repo, 'project/env/internal.txt'), 'ignored');
      await fs.writeFile(path.join(repo, 'skip.txt'), 'ignored');
      await fs.writeFile(path.join(repo, '.gitnexusignore'), 'skip.txt\n');
      await fs.writeFile(path.join(root, 'other.txt'), 'external');
      for (const [name, target] of [
        ['included', '..project/source.txt'],
        ['nested', '..project/ignored.txt'],
        ['environment', 'project/env/internal.txt'],
        ['gone', 'missing'],
        ['dir', '.'],
        ['out', '../other.txt'],
        ['ignored', 'skip.txt'],
      ])
        await fs.symlink(target, path.join(repo, name + '.ts'));
      expect(await findWorkspaceFiles(repo, (name) => name.endsWith('.ts'))).toEqual([
        'included.ts',
      ]);
      expect(await readSafeBounded(repo, 'included.ts', 100)).toBe('class Config {}');
      expect(readSafe(repo, '..project/source.txt')).toBe('class Config {}');
    },
  );
  it('rejects a path whose canonical target escapes through a directory symlink', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-readsafe-repo-'));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-readsafe-outside-'));
    tempDirs.push(repo, outside);
    await fs.writeFile(path.join(outside, 'secret.graphql'), 'query Secret { secret }', 'utf8');
    await fs.symlink(
      outside,
      path.join(repo, 'linked'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    await expect(readSafeBounded(repo, 'linked/secret.graphql', 1024)).resolves.toBeNull();
  });

  it('reads a regular file within the canonical repository root', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-readsafe-repo-'));
    tempDirs.push(repo);
    await fs.writeFile(path.join(repo, 'schema.graphql'), 'query Health { health }', 'utf8');

    expect(readSafe(repo, 'schema.graphql')).toBe('query Health { health }');
    await expect(readSafeBounded(repo, 'schema.graphql', 1024)).resolves.toBe(
      'query Health { health }',
    );
  });

  it('rejects an oversized sparse file before reading its contents', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-readsafe-repo-'));
    tempDirs.push(repo);
    const file = await fs.open(path.join(repo, 'oversized.graphql'), 'w');
    try {
      await file.truncate(16 * 1024 * 1024);
    } finally {
      await file.close();
    }

    await expect(readSafeBounded(repo, 'oversized.graphql', 1024)).resolves.toBeNull();
  });

  it('accepts a regular file whose size is exactly maxBytes', async () => {
    const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-readsafe-repo-'));
    tempDirs.push(repo);
    await fs.writeFile(path.join(repo, 'exact.graphql'), '12345678', 'utf8');

    await expect(readSafeBounded(repo, 'exact.graphql', 8)).resolves.toBe('12345678');
    await expect(readSafeBounded(repo, 'exact.graphql', 7)).resolves.toBeNull();
  });

  it.skipIf(process.platform === 'win32')(
    'reads a final-file symlink whose canonical target stays inside the repository',
    async () => {
      const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-readsafe-repo-'));
      tempDirs.push(repo);
      await fs.writeFile(path.join(repo, 'schema.graphql'), 'query Health { health }', 'utf8');
      await fs.symlink('schema.graphql', path.join(repo, 'schema-link.graphql'), 'file');

      await expect(readSafeBounded(repo, 'schema-link.graphql', 1024)).resolves.toBe(
        'query Health { health }',
      );
    },
  );

  it.skipIf(process.platform === 'win32')(
    'rejects a final-file symlink whose canonical target escapes the repository',
    async () => {
      const repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-readsafe-repo-'));
      const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-readsafe-outside-'));
      tempDirs.push(repo, outside);
      const secret = path.join(outside, 'secret.graphql');
      await fs.writeFile(secret, 'query Secret { secret }', 'utf8');
      await fs.symlink(secret, path.join(repo, 'secret-link.graphql'), 'file');

      await expect(readSafeBounded(repo, 'secret-link.graphql', 1024)).resolves.toBeNull();
    },
  );
});
