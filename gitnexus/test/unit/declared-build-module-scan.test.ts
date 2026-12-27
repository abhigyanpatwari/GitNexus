import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Parser from 'tree-sitter';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createWatchIgnorePredicate } from '../../src/config/ignore-service.js';
import { walkRepositoryPaths } from '../../src/core/ingestion/filesystem-walker.js';
import { linkTestFile } from '../helpers/file-symlink.js';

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

  it('parses each declaration once per watch snapshot and skips unrelated outputs', async () => {
    const parse = vi.spyOn(Parser.prototype, 'parse');
    try {
      const ignored = await createWatchIgnorePredicate(repo);
      expect(ignored(child)).toBe(false);
      expect(ignored('src/build/copied.rs')).toBe(true);
      expect(ignored('src/build/cache', true)).toBe(true);
      expect(parse).toHaveBeenCalledTimes(2);

      await fs.writeFile(path.join(repo, 'src/build.rs'), 'mod copied;\n');
      expect(ignored.declarationCoverageChanged('src/build.rs')).toBe(true);
      expect(ignored(child)).toBe(true);
      expect(ignored('src/build/copied.rs')).toBe(false);
      expect(parse).toHaveBeenCalledTimes(4);
      // The previous child no longer participates in this declaration tree.
      expect(ignored.declarationCoverageChanged(child)).toBe(false);
      expect(parse).toHaveBeenCalledTimes(4);
    } finally {
      parse.mockRestore();
    }
  });

  it.each(['before', 'after'])(
    'keeps an ordinary sibling %s deeply nested conditional paths',
    async (order) => {
      const depth = 16;
      const nested = '#[cfg_attr(feature="x", path="alt")] mod branch {'.repeat(depth);
      // Inline bodies are visited from a stack. Exercise both traversal orders.
      const siblings = [
        '#[path="build"] mod regular { mod proof; }',
        nested + 'mod leaf;' + '}'.repeat(depth),
      ];
      if (order === 'after') siblings.reverse();
      await fs.writeFile(path.join(repo, 'src/build.rs'), siblings.join('\n'));
      expect((await createWatchIgnorePredicate(repo))(child)).toBe(false);
    },
  );

  it('keeps children in the declaring inline body across same-named cfg alternatives', async () => {
    await fs.writeFile(
      path.join(repo, 'src/build.rs'),
      [
        '#[cfg(unix)] #[path="build/a"] mod platform { mod inner { mod x; } }',
        '#[cfg(not(unix))] #[path="build/b"] mod platform { mod inner { mod y; } }',
      ].join('\n'),
    );
    const files = ['a/inner/x.rs', 'b/inner/y.rs', 'a/inner/y.rs', 'b/inner/x.rs'].map(
      (name) => 'src/build/' + name,
    );
    for (const file of files) {
      await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
      await fs.writeFile(path.join(repo, file), 'pub fn value() {}');
    }
    const scan = new Set((await walkRepositoryPaths(repo)).map(({ path }) => path));
    const ignored = await createWatchIgnorePredicate(repo);
    expect(files.filter((file) => scan.has(file))).toEqual(files.slice(0, 2));
    expect(files.filter((file) => !ignored(file))).toEqual(files.slice(0, 2));
  });

  it.each(['src/lib.rs', 'src/route.rs'])(
    'keeps both child directories when %s redirects a second target to build.rs',
    async (redirect) => {
      // main.rs selects a plain module. The library reaches the same file
      // directly or through an ordinary sibling, changing the child base.
      await fs.writeFile(path.join(repo, 'src/lib.rs'), 'mod route;');
      await fs.writeFile(path.join(repo, redirect), '#[path="build.rs"] mod build;');
      await fs.writeFile(path.join(repo, 'src/build.rs'), 'mod bridge;');
      await fs.writeFile(path.join(repo, 'src/bridge.rs'), '#[path="build/proof.rs"] mod proof;');
      const implicit = 'src/build/bridge.rs';
      await fs.writeFile(path.join(repo, implicit), 'pub fn other() {}');
      const files = (await walkRepositoryPaths(repo)).map((entry) => entry.path);
      const ignored = await createWatchIgnorePredicate(repo);
      for (const file of [implicit, child]) {
        expect(files).toContain(file);
        expect(ignored(file)).toBe(false);
      }
      await fs.writeFile(path.join(repo, redirect), '');
      expect(ignored.declarationCoverageChanged(redirect)).toBe(true);
      expect(ignored(child)).toBe(true);
      expect(ignored(implicit)).toBe(false);
    },
  );

  it('checks a second route only when its child can lead back into the build directory', async () => {
    await fs.writeFile(path.join(repo, 'src/main.rs'), 'mod build; mod route; fn main() {}');
    await fs.writeFile(path.join(repo, 'src/build.rs'), 'mod part;');
    await fs.writeFile(path.join(repo, 'src/build/part.rs'), 'pub fn work() {}');
    await fs.writeFile(path.join(repo, 'src/route.rs'), '#[path="build.rs"] mod redirected;');
    const parse = vi.spyOn(Parser.prototype, 'parse');
    try {
      const ignored = await createWatchIgnorePredicate(repo);
      expect(ignored('src/build/part.rs')).toBe(false);
      expect(ignored(child)).toBe(true);
      expect(parse).toHaveBeenCalledTimes(2);
      // The probe of the other base must still invalidate this snapshot.
      await fs.writeFile(path.join(repo, 'src/part.rs'), '#[path="build/proof.rs"] mod proof;');
      expect(ignored.declarationCoverageChanged('src/part.rs')).toBe(true);
      expect(ignored(child)).toBe(false);
      await fs.unlink(path.join(repo, 'src/part.rs'));
      expect(ignored.declarationCoverageChanged('src/part.rs')).toBe(true);
      expect(ignored(child)).toBe(true);
    } finally {
      parse.mockRestore();
    }
  });

  it.each(['lib', 'bin', 'example', 'test', 'bench'])(
    'tracks a nested build directory when Cargo changes the %s target path',
    async (kind) => {
      const target = kind === 'lib' ? '[lib]' : `[[${kind}]]\nname="tool"`;
      const entry = manifest + `${target}\npath="src/tool.rs"\n`;
      const leaf = 'src/foo/build/read.rs';
      await fs.mkdir(path.join(repo, 'src/foo/build'), { recursive: true });
      await fs.writeFile(path.join(repo, 'src/tool.rs'), 'mod foo; fn main() {}');
      await fs.writeFile(path.join(repo, 'src/foo.rs'), 'mod build;');
      await fs.writeFile(path.join(repo, 'src/foo/build.rs'), 'mod read;');
      await fs.writeFile(path.join(repo, leaf), 'pub fn read() {}');
      const ignored = await createWatchIgnorePredicate(repo);
      expect(ignored(leaf)).toBe(true);
      for (const content of [entry, manifest]) {
        await fs.writeFile(path.join(repo, 'Cargo.toml'), content);
        expect(ignored.declarationCoverageChanged('Cargo.toml')).toBe(true);
        expect(ignored(leaf)).toBe(content === manifest);
        const scan = await walkRepositoryPaths(repo);
        expect(scan.some((file) => file.path === leaf)).toBe(content === entry);
      }
    },
  );

  it('discards the default binary when Cargo disables automatic discovery', async () => {
    await fs.writeFile(path.join(repo, 'src/lib.rs'), 'pub fn other() {}');
    const ignored = await createWatchIgnorePredicate(repo);
    expect(ignored(child)).toBe(false);
    await fs.writeFile(path.join(repo, 'Cargo.toml'), manifest + 'autobins=false\n');
    expect(ignored.declarationCoverageChanged('Cargo.toml')).toBe(true);
    expect(ignored(child)).toBe(true);
    expect((await walkRepositoryPaths(repo)).map((entry) => entry.path)).not.toContain(child);
  });

  it.each(['src/bin/tool.rs', 'src/bin/tool/main.rs'])(
    'tracks an inferred binary at %s that selects a module outside the unignored directory',
    async (entry) => {
      await fs.writeFile(path.join(repo, '.gitnexusignore'), '!src/bin/\n');
      await fs.writeFile(path.join(repo, 'src/main.rs'), 'fn main() {}');
      await fs.unlink(path.join(repo, 'src/build.rs'));
      await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod proof;');
      const file = path.join(repo, entry);
      const relative = path.posix.relative(path.posix.dirname(entry), 'src/build/mod.rs');
      const source = `#[path="${relative}"] mod build; fn main() {}`;
      const ignored = await createWatchIgnorePredicate(repo);
      const check = async (visible: boolean) => {
        const scan = await walkRepositoryPaths(repo);
        expect(scan.some((f) => f.path === child)).toBe(visible);
        expect(ignored(child)).toBe(!visible);
        expect(ignored('src/build/cache/deep/output.rs')).toBe(true);
      };
      await check(false);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, source);
      expect(ignored.declarationCoverageChanged(entry)).toBe(true);
      await check(true);
      const disabled = manifest + 'autobins=false\n';
      for (const config of [disabled, disabled + '[[bin]]\nname="tool"\n']) {
        await fs.writeFile(path.join(repo, 'Cargo.toml'), config);
        expect(ignored.declarationCoverageChanged('Cargo.toml')).toBe(true);
        await check(config !== disabled);
      }
      await fs.unlink(file);
      expect(ignored.declarationCoverageChanged(entry)).toBe(true);
      await check(false);
    },
  );

  it.each([
    ['test', 'tests', 'check.rs'],
    ['example', 'examples', 'check/main.rs'],
    ['bench', 'benches', 'check.rs'],
  ])(
    'tracks inferred and pathless %s targets that redirect into src/build',
    async (kind, folder, file) => {
      await fs.unlink(path.join(repo, 'src/build.rs'));
      await fs.writeFile(path.join(repo, 'src/main.rs'), 'fn main() {}');
      await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod proof;');
      const entry = folder + '/' + file;
      const target = path.join(repo, entry);
      const relative = path.posix.relative(path.posix.dirname(entry), 'src/build/mod.rs');
      const ignored = await createWatchIgnorePredicate(repo);
      const check = async (visible: boolean) => {
        const paths = (await walkRepositoryPaths(repo)).map((item) => item.path);
        expect(paths.includes(child)).toBe(visible);
        expect(ignored(child)).toBe(!visible);
        expect(paths).not.toContain('src/build/cache/deep/output.rs');
      };
      await check(false);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, `#[path="${relative}"] mod build; fn main() {}`);
      expect(ignored.declarationCoverageChanged(entry)).toBe(true);
      await check(true);
      await fs.writeFile(path.join(repo, 'other.rs'), 'fn main() {}');
      const disabled = manifest + `auto${folder}=false\n`;
      const named = disabled + `[[${kind}]]\nname="check"\n`;
      for (const config of [disabled, named, named + 'path="other.rs"\n']) {
        await fs.writeFile(path.join(repo, 'Cargo.toml'), config);
        expect(ignored.declarationCoverageChanged('Cargo.toml')).toBe(true);
        await check(config === named);
      }
      await fs.writeFile(path.join(repo, '.gitnexusignore'), folder + '/\n');
      await fs.writeFile(path.join(repo, 'Cargo.toml'), manifest);
      expect((await createWatchIgnorePredicate(repo))(child)).toBe(true);
    },
  );

  it('honors implicit, disabled and relocated package build scripts', async () => {
    await fs.unlink(path.join(repo, 'src/build.rs'));
    await fs.writeFile(path.join(repo, 'src/main.rs'), 'fn main() {}');
    await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod proof;');
    const ignored = await createWatchIgnorePredicate(repo);
    expect(ignored(child)).toBe(true);
    await fs.writeFile(
      path.join(repo, 'build.rs'),
      '#[path="src/build/mod.rs"] mod support; fn main() {}',
    );
    expect(ignored.declarationCoverageChanged('build.rs')).toBe(true);
    await fs.writeFile(path.join(repo, 'other.rs'), 'fn main() {}');
    for (const value of ['', 'build=false', 'build=true', 'build="other.rs"']) {
      await fs.writeFile(path.join(repo, 'Cargo.toml'), manifest + value);
      ignored.declarationCoverageChanged('Cargo.toml');
      const visible = value === '' || value === 'build=true';
      expect(ignored(child)).toBe(!visible);
      expect((await walkRepositoryPaths(repo)).some((item) => item.path === child)).toBe(visible);
    }
  });

  it('does not let an ignored binary expose a redirected module', async () => {
    await fs.writeFile(path.join(repo, 'src/main.rs'), 'fn main() {}');
    await fs.unlink(path.join(repo, 'src/build.rs'));
    await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod proof;');
    await fs.mkdir(path.join(repo, 'src/bin/tool'), { recursive: true });
    await fs.writeFile(
      path.join(repo, 'src/bin/tool/main.rs'),
      '#[path="../../build/mod.rs"] mod build; fn main() {}',
    );
    for (const rules of ['', '!src/bin/\nsrc/bin/tool/\n']) {
      await fs.writeFile(path.join(repo, '.gitnexusignore'), rules);
      expect((await walkRepositoryPaths(repo)).map((entry) => entry.path)).not.toContain(child);
      const ignored = await createWatchIgnorePredicate(repo);
      expect(ignored(child)).toBe(true);
    }
  });

  it.each(['target', 'out', 'node_modules'])(
    'does not read an owner under an ignored %s ancestor to admit a child',
    async (ancestor) => {
      const bridge = ancestor + '/src/build.rs';
      await fs.mkdir(path.dirname(path.join(repo, bridge)), { recursive: true });
      await fs.writeFile(
        path.join(repo, 'src/build.rs'),
        '#[path="../' + bridge + '"] mod foreign;',
      );
      await fs.writeFile(path.join(repo, bridge), '#[path="../../src/build/proof.rs"] mod proof;');
      const files = (await walkRepositoryPaths(repo)).map((entry) => entry.path);
      const ignored = await createWatchIgnorePredicate(repo);
      expect(files).toContain('src/build.rs');
      for (const file of [bridge, child]) {
        expect(files).not.toContain(file);
        expect(ignored(file)).toBe(true);
      }
    },
  );

  it('tracks a nested build module only through a declared parent', async () => {
    const owner = 'src/foo/build/mod.rs';
    const sibling = 'src/foo/build.rs';
    const read = 'src/foo/build/read.rs';
    await fs.mkdir(path.join(repo, 'src/foo/build'), { recursive: true });
    await fs.writeFile(path.join(repo, 'src/foo.rs'), 'pub mod build;');
    await fs.writeFile(path.join(repo, owner), 'pub mod read;');
    await fs.writeFile(path.join(repo, read), 'pub fn entry() {}');
    const scan = async () => (await walkRepositoryPaths(repo)).map((entry) => entry.path);
    expect(await scan()).not.toContain(owner);
    await fs.writeFile(path.join(repo, 'src/main.rs'), 'mod foo; fn main() {}');
    const ignored = await createWatchIgnorePredicate(repo);
    expect(ignored(read)).toBe(false);
    expect(await scan()).toContain(read);
    await fs.writeFile(path.join(repo, sibling), 'pub fn entry() {}');
    expect(ignored.declarationCoverageChanged(sibling)).toBe(true);
    expect(ignored(read)).toBe(true);
    expect(ignored.watchesDeclarationPresence(owner, false)).toBe(true);
    expect(await scan()).not.toContain(owner);
    await fs.unlink(path.join(repo, sibling));
    expect(ignored.declarationCoverageChanged(sibling)).toBe(true);
    expect(ignored(read)).toBe(false);
    expect(await scan()).toContain(read);
  });

  it('ignores declarations under a virtual environment within an admitted directory', async () => {
    const bridge = 'src/build/env/bridge.rs';
    const marker = path.join(repo, 'src/build/env/pyvenv.cfg');
    await fs.mkdir(path.dirname(marker));
    await fs.writeFile(
      path.join(repo, 'src/build.rs'),
      '#[path="build/env/bridge.rs"] mod bridge;',
    );
    await fs.writeFile(path.join(repo, bridge), '#[path="../proof.rs"] mod proof;');
    const ignored = await createWatchIgnorePredicate(repo);
    const input = 'src/build/env/pyvenv.cfg';
    expect(ignored(child)).toBe(false);
    for (const hidden of [true, false]) {
      expect(ignored.watchesDeclarationPresence(input, false)).toBe(true);
      if (hidden) await fs.writeFile(marker, 'home = python\n');
      else await fs.unlink(marker);
      expect(ignored.declarationCoverageChanged(input)).toBe(true);
      const files = new Set((await walkRepositoryPaths(repo)).map((file) => file.path));
      const fresh = await createWatchIgnorePredicate(repo);
      expect(fresh.watchesDeclarationPresence(input, false)).toBe(true);
      for (const file of [bridge, child]) {
        expect(files.has(file), file).toBe(!hidden);
        expect(ignored(file), file).toBe(hidden);
        expect(fresh(file), file).toBe(hidden);
      }
    }
  });

  it('watches the other spelling of an example module without admitting its output', async () => {
    const other = 'examples/build/mod.rs';
    await fs.mkdir(path.join(repo, 'examples/build'), { recursive: true });
    await fs.writeFile(path.join(repo, 'examples/demo.rs'), 'mod build; fn main() {}');
    await fs.writeFile(path.join(repo, 'examples/build.rs'), 'pub fn entry() {}');
    const ignored = await createWatchIgnorePredicate(repo);
    expect(ignored.watchesDeclarationPresence('examples/build', true)).toBe(true);
    expect(ignored.watchesDeclarationPresence(other, false)).toBe(true);
    expect(ignored.watchesDeclarationPresence('examples/build/output.rs', false)).toBe(false);
    await fs.writeFile(path.join(repo, other), 'pub fn entry() {}');
    expect(ignored(other)).toBe(true);
    expect((await walkRepositoryPaths(repo)).map((entry) => entry.path)).not.toContain(other);
  });

  it('tracks a source outside the build directory that declares a child back inside it', async () => {
    const bridge = 'src/elsewhere.rs';
    const leaf = 'src/build/leaf.rs';
    await fs.writeFile(path.join(repo, leaf), 'pub fn leaf() {}\n');
    const ignored = await createWatchIgnorePredicate(repo);
    expect(ignored(leaf)).toBe(true);
    await fs.writeFile(path.join(repo, bridge), '#[path = "build/leaf.rs"] mod leaf;\n');
    expect(ignored.declarationCoverageChanged(bridge)).toBe(true);
    expect(ignored(leaf)).toBe(false);
    const scan = async () => (await walkRepositoryPaths(repo)).map((entry) => entry.path);
    expect(await scan()).toContain(leaf);
    await fs.writeFile(path.join(repo, '.gitignore'), bridge + '\n');
    expect(await scan()).not.toContain(leaf);
    expect((await createWatchIgnorePredicate(repo))(leaf)).toBe(true);
  });

  it('follows selected children and stops at conflicting, undeclared and ignored paths', async () => {
    const proof = 'src/build/proof';
    const nested = proof + '/details.rs';
    const alternative = proof + '/mod.rs';
    const literal = 'src/build/literal.rs';
    await fs.mkdir(path.join(repo, proof));
    await fs.writeFile(path.join(repo, child), 'mod details;\n#[path = "literal.rs"] mod alt;\n');
    await fs.writeFile(path.join(repo, nested), '');
    await fs.writeFile(path.join(repo, literal), '#[path = "proof.rs"] mod cycle;\n');
    const scan = async () =>
      (await walkRepositoryPaths(repo))
        .map((entry) => entry.path)
        .filter((file) => file.startsWith('src/build/'))
        .sort();
    expect(await scan()).toEqual([literal, child, nested]);
    await fs.writeFile(path.join(repo, alternative), 'mod details;\n');
    expect(await scan()).toEqual([]);
    await fs.unlink(path.join(repo, alternative));
    await fs.writeFile(path.join(repo, '.gitignore'), child + '\n');
    expect(await scan()).toEqual([]);
  });

  it('retains an explicit child even when a second declaration has conflicting paths', async () => {
    const alternative = 'src/build/proof/mod.rs';
    await fs.mkdir(path.join(repo, 'src/build/proof'));
    await fs.writeFile(path.join(repo, alternative), '');
    const explicit = '#[path="build/proof.rs"] mod selected;';
    for (const body of [explicit + '\nmod proof;', 'mod proof;\n' + explicit]) {
      await fs.writeFile(path.join(repo, 'src/build.rs'), body);
      const scanned = (await walkRepositoryPaths(repo)).map((entry) => entry.path);
      expect(scanned).toContain(child);
      expect(scanned).not.toContain(alternative);
      const ignored = await createWatchIgnorePredicate(repo);
      expect(ignored.watchesDeclarationPresence(child, false)).toBe(true);
    }
  });

  it('uses the recorded size limit when replaying a scan for status', async () => {
    await fs.unlink(path.join(repo, 'src/build.rs'));
    const owner = 'src/build/mod.rs';
    await fs.writeFile(path.join(repo, owner), 'mod proof;\n//' + 'x'.repeat(600 * 1024));
    vi.stubEnv('GITNEXUS_MAX_FILE_SIZE', '512');
    try {
      const scan = async (maxFileSizeBytes: number) =>
        (await walkRepositoryPaths(repo, undefined, { maxFileSizeBytes, quiet: true }))
          .map((file) => file.path)
          .filter((file) => file.startsWith('src/build/'))
          .sort();
      expect(await scan(1024 * 1024)).toEqual([owner, child]);
      vi.stubEnv('GITNEXUS_MAX_FILE_SIZE', '1024');
      expect(await scan(512 * 1024)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('uses the declaring file for literal child paths and the module directory for plain mod', async () => {
    const root = path.join(repo, 'src/main.rs');
    const owner = path.join(repo, 'src/build.rs');
    const copied = 'src/build/copied.rs';
    await fs.writeFile(root, '#[path = "build.rs"] mod build; fn main() {}\n');
    await fs.writeFile(owner, 'mod proof;\n#[path = "build/copied.rs"] mod chosen;\n');
    await fs.writeFile(path.join(repo, 'src/proof.rs'), 'pub fn read() {}\n');
    const ignored = await createWatchIgnorePredicate(repo);
    expect(ignored(child)).toBe(true);
    expect(ignored(copied)).toBe(false);
    const files = (await walkRepositoryPaths(repo)).map((file) => file.path);
    expect(files).toContain('src/proof.rs');
    expect(files).toContain(copied);
    expect(files).not.toContain(child);

    // A second crate root can reach the same file via implicit lookup.
    await fs.writeFile(path.join(repo, 'src/lib.rs'), 'mod build;\n');
    expect(ignored.declarationCoverageChanged('src/lib.rs')).toBe(true);
    expect(ignored(child)).toBe(false);
    expect(ignored(copied)).toBe(false);

    // A competing owner invalidates only the implicit lookup. Recheck
    // both spellings on the next event, including the previously absent one.
    const other = 'src/build/mod.rs';
    await fs.writeFile(path.join(repo, other), 'mod proof;\n');
    expect(ignored.declarationCoverageChanged(other)).toBe(true);
    expect(ignored(child)).toBe(true);
    expect(ignored(copied)).toBe(false);
    await fs.unlink(path.join(repo, other));
    expect(ignored.declarationCoverageChanged(other)).toBe(true);
    expect(ignored(child)).toBe(false);
  });

  it('selects literal paths without falling back to competing files', async () => {
    const owner = 'src/build/mod.rs';
    const copied = 'src/build/copied.rs';
    await fs.writeFile(
      path.join(repo, 'src/main.rs'),
      '#[cfg_attr(all(), cfg_attr(not(any()), path = "b\\u{75}ild/mod.rs"))] mod renamed;\n',
    );
    await fs.writeFile(path.join(repo, owner), '#[path = r#"copied.rs"#] pub mod proof;\n');
    const ignored = await createWatchIgnorePredicate(repo);
    expect(ignored(owner)).toBe(false);
    expect(ignored(copied)).toBe(false);
    expect(ignored(child)).toBe(true);
    const files = (await walkRepositoryPaths(repo)).map((file) => file.path);
    expect(files).toContain(owner);
    expect(files).toContain(copied);
    expect(files).not.toContain(child);
    await fs.writeFile(path.join(repo, owner), '#[cfg_attr(any(), path="missing.rs")] mod proof;');
    expect(ignored.declarationCoverageChanged(owner)).toBe(true);
    expect(ignored(copied)).toBe(true);
    expect(ignored(child)).toBe(false);
  });

  it('follows only the children of an inline module and refreshes its declaration', async () => {
    await fs.unlink(path.join(repo, 'src/build.rs'));
    const ignored = await createWatchIgnorePredicate(repo);
    expect(ignored(child)).toBe(true);
    const main = path.join(repo, 'src/main.rs');
    const files = async () =>
      (await walkRepositoryPaths(repo))
        .map((entry) => entry.path)
        .filter((file) => file.startsWith('src/build/'));
    for (const declaration of [
      'mod /* inline */ r#build { mod proof; }',
      '#[path="build"] mod selected { #[path="proof.rs"] mod source; }',
    ]) {
      await fs.writeFile(main, declaration + ' fn main() {}');
      expect(ignored.declarationCoverageChanged('src/main.rs')).toBe(true);
      expect(ignored(child)).toBe(false);
      expect(await files()).toEqual([child]);
      await fs.writeFile(main, '#[cfg(any())] mod build { mod proof; } fn main() {}');
      expect(ignored.declarationCoverageChanged('src/main.rs')).toBe(true);
      expect(ignored(child)).toBe(true);
      expect(await files()).toEqual([]);
    }
  });

  it('skips parsing when neither owner exists and notices a new declaration file', async () => {
    await fs.unlink(path.join(repo, 'src/build.rs'));
    const parse = vi.spyOn(Parser.prototype, 'parse');
    try {
      const ignored = await createWatchIgnorePredicate(repo);
      const owner = 'src/build/mod.rs';
      expect(ignored(child)).toBe(true);
      expect(ignored.watchesDeclarationPresence(owner, false)).toBe(true);
      expect(parse).not.toHaveBeenCalled();
      await fs.writeFile(path.join(repo, owner), 'mod proof;');
      expect(ignored.declarationCoverageChanged(owner)).toBe(true);
      expect(ignored(child)).toBe(false);
    } finally {
      parse.mockRestore();
    }
  });

  it('keeps ignored, redirected and undeclared output trees pruned', async () => {
    const root = path.join(repo, 'src/main.rs');
    await fs.unlink(path.join(repo, 'src/build.rs'));
    await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod proof;\n');
    await fs.writeFile(root, '#[cfg_attr(all(), path = "elsewhere.rs")] mod build;\n');
    expect((await createWatchIgnorePredicate(repo))('src/build', true)).toBe(true);
    await fs.writeFile(root, 'mod build;\n');
    await fs.writeFile(path.join(repo, '.gitnexusignore'), child + '\n');
    await fs.writeFile(
      path.join(repo, 'src/build/mod.rs'),
      '#[path = "proof.rs"] mod chosen;\n#[path = "../elsewhere.rs"] mod elsewhere;\n',
    );
    expect((await createWatchIgnorePredicate(repo))(child)).toBe(true);
    expect((await walkRepositoryPaths(repo)).map((file) => file.path)).not.toContain(child);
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

  it.each([
    [child, 'src/build/proof/mod.rs'],
    ['src/build/proof/mod.rs', child],
  ])('tracks the presence of ignored %s before visiting its parent', async (hidden, visible) => {
    await fs.mkdir(path.join(repo, 'src/build/proof'));
    await fs.writeFile(path.join(repo, 'src/build/proof/mod.rs'), '');
    await fs.writeFile(path.join(repo, '.gitignore'), hidden + '\n');
    const ignored = await createWatchIgnorePredicate(repo);
    expect(ignored.watchesDeclarationPresence(hidden)).toBe(true);
    expect(ignored.watchesDeclarationPresence(hidden, false)).toBe(true);
    expect(ignored.watchesDeclarationPresence(hidden, true)).toBe(false);
    expect(ignored.watchesDeclarationPresence('src/build/proof', true)).toBe(true);
    expect(ignored.watchesDeclarationPresence('src/build/copied.rs')).toBe(false);
    expect(ignored.watchesDeclarationPresence('src/build/cache', true)).toBe(false);
    expect(ignored(hidden)).toBe(true);
    const scan = async () => (await walkRepositoryPaths(repo)).map((entry) => entry.path);
    expect(await scan()).not.toContain(visible);
    await fs.unlink(path.join(repo, hidden));
    expect(await scan()).toContain(visible);
  });

  it('does not watch ignored files selected by a literal path for conflicts', async () => {
    await fs.writeFile(path.join(repo, 'src/build.rs'), '#[path = "build/proof.rs"] mod part;');
    await fs.writeFile(path.join(repo, '.gitignore'), child + '\n');
    const ignored = await createWatchIgnorePredicate(repo);
    expect(ignored.watchesDeclarationPresence(child, false)).toBe(false);
    expect(ignored.watchesDeclarationPresence('src/build/proof/mod.rs')).toBe(false);
  });

  it.each([
    ['feature = "disabled", cfg(any())', true],
    ['feature = "disabled", cfg(false)', true],
    ['feature = "disabled", cfg_attr(all(), cfg(any()))', true],
    ['feature = "disabled", cfg(feature = "other")', true],
    ['all(), cfg(any())', false],
    ['any(), cfg(any())', true],
  ])('considers the surviving choices of cfg_attr(%s)', async (attributes, included) => {
    await fs.writeFile(
      path.join(repo, 'src/main.rs'),
      '#[cfg_attr(' + attributes + ')] mod build;',
    );
    const files = (await walkRepositoryPaths(repo)).map((entry) => entry.path);
    expect(files.includes(child)).toBe(included);
  });

  it.each([
    'path = "build/copied.rs", cfg(any())',
    'cfg_attr(all(), cfg(any())), path = "build/copied.rs"',
    'path = "build/copied.rs", cfg_attr(all(), cfg(any()))',
  ])('discards all paths from an impossible cfg_attr branch (%s)', async (attributes) => {
    await fs.writeFile(
      path.join(repo, 'src/build.rs'),
      '#[cfg_attr(feature = "off", ' + attributes + ')] mod proof;',
    );
    const files = (await walkRepositoryPaths(repo)).map((entry) => entry.path);
    expect(files).toContain(child);
    expect(files).not.toContain('src/build/copied.rs');
  });

  it('admits a child declared through an in-repository owner symlink', async ({ skip }) => {
    await fs.rename(path.join(repo, 'src/build.rs'), path.join(repo, 'decls.rs'));
    // Canonical target: on macOS os.tmpdir() is under /var, a link to /private/var,
    // and an owner reached through a directory link is refused by design.
    await linkTestFile(
      path.join(await fs.realpath(repo), 'decls.rs'),
      path.join(repo, 'src/build.rs'),
      skip,
    );
    expect((await walkRepositoryPaths(repo)).map((entry) => entry.path)).toContain(child);
    expect((await createWatchIgnorePredicate(repo))(child)).toBe(false);
  });

  it.for(['.gitignore', '.gitnexusignore', '.git/info/exclude'])(
    'honors %s for the symlink referent',
    async (control, { skip }) => {
      await fs.rename(path.join(repo, 'src/build.rs'), path.join(repo, 'decls.rs'));
      await linkTestFile('../decls.rs', path.join(repo, 'src/build.rs'), skip);
      await fs.writeFile(path.join(repo, control), '/decls.rs\n');
      expect((await walkRepositoryPaths(repo)).map((entry) => entry.path)).not.toContain(child);
      expect((await createWatchIgnorePredicate(repo))(child)).toBe(true);
    },
  );

  it('refuses declaration owners reached through an outside or linked directory', async ({
    skip,
  }) => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-module-outside-'));
    const owner = path.join(repo, 'src/build.rs');
    try {
      await fs.rename(owner, path.join(outside, 'decls.rs'));
      await linkTestFile(path.join(outside, 'decls.rs'), owner, skip);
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
      await linkTestFile('../aliases/decls.rs', owner, skip);
      expect((await walkRepositoryPaths(repo)).map((entry) => entry.path)).not.toContain(child);
      expect((await createWatchIgnorePredicate(repo))(child)).toBe(true);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it('scans and watches a declared directory-form owner and its children', async () => {
    await fs.unlink(path.join(repo, 'src/build.rs'));
    await fs.writeFile(
      path.join(repo, 'src/build/mod.rs'),
      `pub mod proof;
pub fn mapped_marker() -> &'static str { "src/build/mod.rs" }
`,
    );
    const scan = await walkRepositoryPaths(repo);
    expect(scan.map((entry) => entry.path)).toEqual(
      expect.arrayContaining(['src/build/mod.rs', child]),
    );
    expect(
      scan
        .filter((entry) => entry.path.startsWith('src/build/'))
        .map((entry) => entry.path)
        .sort(),
    ).toEqual(['src/build/mod.rs', child].sort());
    const ignored = await createWatchIgnorePredicate(repo);
    expect(ignored('src/build', true)).toBe(false);
    expect(ignored('src/build/mod.rs')).toBe(false);
    expect(ignored(child)).toBe(false);
    expect(ignored('src/build/copied.rs')).toBe(true);
    expect(ignored('src/build/cache', true)).toBe(true);
    await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod replacement;');
    expect(ignored.declarationCoverageChanged('src/build/mod.rs')).toBe(true);
    expect(ignored(child)).toBe(true);
    expect(ignored('src/build/replacement.rs')).toBe(false);
  });

  it('drops directory-form coverage when the file-form owner appears beside it', async () => {
    await fs.unlink(path.join(repo, 'src/build.rs'));
    await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod proof;');
    const ignored = await createWatchIgnorePredicate(repo);
    expect(ignored(child)).toBe(false);
    expect(ignored('src/build/mod.rs')).toBe(false);
    await fs.writeFile(path.join(repo, 'src/build.rs'), 'mod proof;');
    expect(ignored.declarationCoverageChanged('src/build.rs')).toBe(true);
    expect(ignored(child)).toBe(true);
    const scanned = (await walkRepositoryPaths(repo)).map((entry) => entry.path);
    expect(scanned).not.toContain(child);
    expect(scanned).not.toContain('src/build/mod.rs');
    // The ordinary source remains searchable even if it cannot own the module.
    expect(scanned).toContain('src/build.rs');
    // Keep watching the conflicting owner so removing it can restore coverage.
    expect(ignored('src/build/mod.rs')).toBe(false);
    await fs.unlink(path.join(repo, 'src/build.rs'));
    expect(ignored.declarationCoverageChanged('src/build.rs')).toBe(true);
    expect(ignored(child)).toBe(false);
    expect(ignored('src/build/mod.rs')).toBe(false);
  });

  it('admits a directory-form owner declared through a conventional path attribute', async () => {
    await fs.unlink(path.join(repo, 'src/build.rs'));
    await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod proof;');
    await fs.writeFile(
      path.join(repo, 'src/main.rs'),
      '#[path = "build/mod.rs"]\nmod build;\nfn main() {}\n',
    );
    const scanned = (await walkRepositoryPaths(repo)).map((entry) => entry.path);
    expect(scanned).toContain('src/build/mod.rs');
    expect(scanned).toContain(child);
    await fs.writeFile(
      path.join(repo, 'src/main.rs'),
      '#[path = "./build/mod.rs"]\nmod build;\nfn main() {}\n',
    );
    expect((await walkRepositoryPaths(repo)).map((entry) => entry.path)).toContain(child);
    await fs.writeFile(
      path.join(repo, 'src/main.rs'),
      '#[cfg_attr(unix, path = "build/mod.rs")]\nmod build;\nfn main() {}\n',
    );
    expect((await walkRepositoryPaths(repo)).map((entry) => entry.path)).toContain(
      'src/build/mod.rs',
    );
  });

  it('does not admit src/build when the path attribute names another file', async () => {
    await fs.unlink(path.join(repo, 'src/build.rs'));
    await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod proof;');
    await fs.writeFile(path.join(repo, 'src/elsewhere.rs'), 'mod proof;\n');
    await fs.writeFile(
      path.join(repo, 'src/main.rs'),
      '#[path = "elsewhere.rs"]\nmod build;\nfn main() {}\n',
    );
    const scanned = (await walkRepositoryPaths(repo)).map((entry) => entry.path);
    expect(scanned).toContain('src/elsewhere.rs');
    expect(scanned).not.toContain('src/build/mod.rs');
    expect(scanned).not.toContain(child);
  });

  it('does not scan a directory-form owner the crate never declares', async () => {
    await fs.unlink(path.join(repo, 'src/build.rs'));
    await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod proof;');
    await fs.writeFile(path.join(repo, 'src/main.rs'), 'fn main() {}\n');
    const scanned = (await walkRepositoryPaths(repo)).map((entry) => entry.path);
    expect(scanned).not.toContain('src/build/mod.rs');
    expect(scanned).not.toContain(child);
    expect((await createWatchIgnorePredicate(repo))(child)).toBe(true);
  });

  it('admits a directory-form owner reached through an in-repository symlink', async ({ skip }) => {
    await fs.unlink(path.join(repo, 'src/build.rs'));
    await fs.writeFile(path.join(repo, 'decls.rs'), 'mod proof;');
    await linkTestFile(
      path.join(await fs.realpath(repo), 'decls.rs'),
      path.join(repo, 'src/build/mod.rs'),
      skip,
    );
    expect((await walkRepositoryPaths(repo)).map((entry) => entry.path)).toContain(child);
    expect((await walkRepositoryPaths(repo)).map((entry) => entry.path)).toContain(
      'src/build/mod.rs',
    );
    expect((await createWatchIgnorePredicate(repo))('src/build/mod.rs')).toBe(false);
  });

  it('refuses a directory-form owner reached through an outside symlink', async ({ skip }) => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-module-outside-'));
    try {
      await fs.unlink(path.join(repo, 'src/build.rs'));
      await fs.writeFile(path.join(outside, 'mod.rs'), 'mod proof;');
      await linkTestFile(path.join(outside, 'mod.rs'), path.join(repo, 'src/build/mod.rs'), skip);
      const scanned = (await walkRepositoryPaths(repo)).map((entry) => entry.path);
      expect(scanned).not.toContain(child);
      expect(scanned).not.toContain('src/build/mod.rs');
      expect((await createWatchIgnorePredicate(repo))(child)).toBe(true);
    } finally {
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it.each([
    ['.gitignore', 'src/build/'],
    ['.gitnexusignore', 'src/build/mod.rs'],
    ['src/.gitignore', 'build/proof.rs'],
  ])('honors %s when the owner or child is excluded by %s', async (control, pattern) => {
    await fs.unlink(path.join(repo, 'src/build.rs'));
    await fs.writeFile(path.join(repo, 'src/build/mod.rs'), 'mod proof;');
    await fs.writeFile(path.join(repo, control), pattern + '\n');
    const scanned = (await walkRepositoryPaths(repo)).map((entry) => entry.path);
    expect(scanned).not.toContain(child);
    expect((await createWatchIgnorePredicate(repo))(child)).toBe(true);
  });

  it('scans a directory-form owner in a nested crate and refreshes when the declaration disappears', async () => {
    const nested = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-nested-build-'));
    try {
      await fs.mkdir(path.join(nested, 'crates/app/src/build'), { recursive: true });
      await fs.writeFile(
        path.join(nested, 'crates/app/Cargo.toml'),
        '[package]\nname="nested-build"\nversion="0.1.0"\nedition="2021"\n',
      );
      await fs.writeFile(path.join(nested, 'crates/app/src/lib.rs'), 'mod build;\n');
      await fs.writeFile(path.join(nested, 'crates/app/src/build/mod.rs'), 'mod part;\n');
      await fs.writeFile(path.join(nested, 'crates/app/src/build/part.rs'), 'pub fn read() {}\n');
      const scan = async () => (await walkRepositoryPaths(nested)).map((entry) => entry.path);
      expect(await scan()).toEqual(
        expect.arrayContaining(['crates/app/src/build/mod.rs', 'crates/app/src/build/part.rs']),
      );
      const ignored = await createWatchIgnorePredicate(nested);
      expect(ignored('crates/app/src/build/part.rs')).toBe(false);
      await fs.writeFile(path.join(nested, 'crates/app/src/lib.rs'), 'fn unused() {}\n');
      expect(ignored.declarationCoverageChanged('crates/app/src/lib.rs')).toBe(true);
      expect(ignored('crates/app/src/build/part.rs')).toBe(true);
      expect(await scan()).not.toContain('crates/app/src/build/mod.rs');
    } finally {
      await fs.rm(nested, { recursive: true, force: true });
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
