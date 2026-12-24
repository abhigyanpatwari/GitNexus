import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWatchIgnorePredicate } from '../../src/config/ignore-service.js';
import { walkRepositoryPaths } from '../../src/core/ingestion/filesystem-walker.js';

describe('declared files in a build module directory', () => {
  let repo: string;
  const child = 'src/build/proof.rs';
  const manifest = '[package]\nname="scan-module"\nversion="0.1.0"\nedition="2021"\n';

  beforeEach(async () => {
    repo = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-build-module-'));
    execFileSync('git', ['init', '-q'], { cwd: repo });
    await fs.mkdir(path.join(repo, 'src/build/cache/deep'), { recursive: true });
    await fs.writeFile(path.join(repo, 'Cargo.toml'), manifest);
    await fs.writeFile(
      path.join(repo, 'src/main.rs'),
      `mod build;
fn main() {
    let proof = build::proof::marker();
    let mapped = build::mapped_marker();
    println!("{proof} + {mapped}");
}
`,
    );
    await fs.writeFile(
      path.join(repo, 'src/build.rs'),
      `pub mod proof;
// mod copied;
#[path = "elsewhere.rs"] mod moved;
#[cfg(any())] mod disabled;
pub fn mapped_marker() -> &'static str { moved::marker() }
`,
    );
    await fs.writeFile(
      path.join(repo, 'src/elsewhere.rs'),
      `pub fn marker() -> &'static str { "src/elsewhere.rs" }\n`,
    );
    await fs.writeFile(
      path.join(repo, child),
      `pub fn marker() -> &'static str { "src/build/proof.rs" }\n`,
    );
    for (const file of [
      'src/build/copied.rs',
      'src/build/moved.rs',
      'src/build/disabled.rs',
      'src/build/cache/deep/output.rs',
    ]) {
      await fs.writeFile(path.join(repo, file), 'pub fn value() {}');
    }
  });

  afterEach(async () => {
    await fs.rm(repo, { recursive: true, force: true });
  });

  it('scans and watches only the declared source and prunes unrelated descendants', async () => {
    const scan = await walkRepositoryPaths(repo);
    expect(scan.map((entry) => entry.path)).toContain('src/elsewhere.rs');
    expect(
      scan.filter((entry) => entry.path.startsWith('src/build/')).map((entry) => entry.path),
    ).toEqual([child]);
    const ignored = await createWatchIgnorePredicate(repo);
    expect(ignored('src/build', true)).toBe(false);
    expect(ignored(child)).toBe(false);
    expect(ignored('src/elsewhere.rs')).toBe(false);
    expect(ignored('src/build/moved.rs')).toBe(true);
    expect(ignored('src/build/cache', true)).toBe(true);
    expect(ignored('src/build/copied.rs')).toBe(true);
    expect(ignored('public/build', true)).toBe(true);
  });

  it('initializes and refreshes watch declarations without loading the ingestion providers', async () => {
    vi.doMock('../../src/core/ingestion/languages/index.js', () => {
      throw new Error('Watch declarations loaded the full ingestion registry');
    });
    try {
      const ignored = await createWatchIgnorePredicate(repo);
      expect(ignored(child)).toBe(false);
      await fs.writeFile(path.join(repo, 'src/build.rs'), 'mod replacement;');
      expect(ignored.declarationCoverageChanged('src/build.rs')).toBe(true);
      expect(ignored(child)).toBe(true);
      expect(ignored('src/build/replacement.rs')).toBe(false);
    } finally {
      vi.doUnmock('../../src/core/ingestion/languages/index.js');
    }
  });

  it.each([
    ['.gitignore', 'src/build/'],
    ['.gitnexusignore', 'src/build/proof.rs'],
    ['src/.gitignore', 'build/proof.rs'],
    ['.git/info/exclude', 'src/build/proof.rs'],
    ['.gitignore', 'src/build.rs'],
  ])('honors %s when it excludes %s', async (control, pattern) => {
    await fs.writeFile(path.join(repo, control), pattern + '\n');
    expect((await walkRepositoryPaths(repo)).map((entry) => entry.path)).not.toContain(child);
    expect((await createWatchIgnorePredicate(repo))(child)).toBe(true);
  });

  it('accepts a unique directory module and refuses ambiguous module files (E0761)', async () => {
    const directoryModule = 'src/build/proof/mod.rs';
    await fs.mkdir(path.join(repo, 'src/build/proof'));
    await fs.rename(path.join(repo, child), path.join(repo, directoryModule));
    await fs.writeFile(
      path.join(repo, directoryModule),
      `pub fn marker() -> &'static str { "src/build/proof/mod.rs" }\n`,
    );
    const scan = async () => (await walkRepositoryPaths(repo)).map((entry) => entry.path);
    expect(await scan()).toContain(directoryModule);
    await fs.writeFile(
      path.join(repo, child),
      `pub fn marker() -> &'static str { "src/build/proof.rs" }\n`,
    );
    const ambiguous = await scan();
    expect(ambiguous).not.toContain(child);
    expect(ambiguous).not.toContain(directoryModule);
  });

  it('admits a child declared through an in-repository owner symlink', async () => {
    await fs.rename(path.join(repo, 'src/build.rs'), path.join(repo, 'decls.rs'));
    // Canonical target: on macOS os.tmpdir() is under /var, a link to /private/var,
    // and an owner reached through a directory link is refused by design.
    await fs.symlink(
      path.join(await fs.realpath(repo), 'decls.rs'),
      path.join(repo, 'src/build.rs'),
    );
    expect((await walkRepositoryPaths(repo)).map((entry) => entry.path)).toContain(child);
    expect((await createWatchIgnorePredicate(repo))(child)).toBe(false);
  });

  it.each(['.gitignore', '.gitnexusignore', '.git/info/exclude'])(
    'honors %s for the symlink referent',
    async (control) => {
      await fs.rename(path.join(repo, 'src/build.rs'), path.join(repo, 'decls.rs'));
      await fs.symlink('../decls.rs', path.join(repo, 'src/build.rs'));
      await fs.writeFile(path.join(repo, control), '/decls.rs\n');
      expect((await walkRepositoryPaths(repo)).map((entry) => entry.path)).not.toContain(child);
      expect((await createWatchIgnorePredicate(repo))(child)).toBe(true);
    },
  );

  it('refuses declaration owners reached through an outside or linked directory', async () => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-module-outside-'));
    const owner = path.join(repo, 'src/build.rs');
    try {
      await fs.rename(owner, path.join(outside, 'decls.rs'));
      await fs.symlink(path.join(outside, 'decls.rs'), owner);
      expect((await walkRepositoryPaths(repo)).map((entry) => entry.path)).not.toContain(child);
      expect((await createWatchIgnorePredicate(repo))(child)).toBe(true);
      await fs.unlink(owner);
      await fs.mkdir(path.join(repo, 'physical'));
      await fs.copyFile(path.join(outside, 'decls.rs'), path.join(repo, 'physical/decls.rs'));
      await fs.symlink(
        'physical',
        path.join(repo, 'aliases'),
        process.platform === 'win32' ? 'junction' : 'dir',
      );
      await fs.symlink('../aliases/decls.rs', owner);
      expect((await walkRepositoryPaths(repo)).map((entry) => entry.path)).not.toContain(child);
      expect((await createWatchIgnorePredicate(repo))(child)).toBe(true);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('requires a module declaration for the owner and refuses two possible owners (E0761)', async () => {
    const root = path.join(repo, 'src/main.rs');
    await fs.writeFile(
      path.join(repo, 'Cargo.toml'),
      '[package]\nname="different-root"\nversion="0.1.0"\nedition="2021"\nautobins=false\n[[bin]]\nname="proof-root"\npath="src/build.rs"\n',
    );
    await fs.writeFile(
      path.join(repo, 'src/build.rs'),
      'mod proof; fn main() { let source = proof::origin(); println!("{source}"); }',
    );
    await fs.writeFile(
      path.join(repo, 'src/proof.rs'),
      'pub fn origin() -> &\'static str { "src/proof.rs" }',
    );
    await fs.writeFile(
      path.join(repo, child),
      'pub fn origin() -> &\'static str { "src/build/proof.rs" }',
    );
    await fs.writeFile(root, 'fn main() {}\n');
    const scan = async () => (await walkRepositoryPaths(repo)).map((entry) => entry.path);
    expect(await scan()).not.toContain(child);
    await fs.writeFile(path.join(repo, 'Cargo.toml'), manifest);
    await fs.writeFile(root, 'mod build; fn main() {}\n');
    await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod proof;');
    expect(await scan()).not.toContain(child);
  });
});
