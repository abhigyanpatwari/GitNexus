import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReadStream } from 'node:fs';
import fs, { type FileHandle } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { GraphNode, RenamePlan } from 'gitnexus-shared';
import {
  extensionlessHead,
  RenamePreviewPlans,
  renameSourceInventory,
} from '../../src/mcp/local/rename/preview-plans.js';
import {
  renameResolutionVersion,
  validateRenameResolution,
} from '../../src/mcp/local/rename/resolution-version.js';

// Passes through to the real module; lets a test see which files get streamed.
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, createReadStream: vi.fn(actual.createReadStream) };
});

describe('immutable rename preview capabilities', () => {
  let root: string;
  let store: RenamePreviewPlans;
  let plan: RenamePlan;
  const nodes: GraphNode[] = [
    {
      id: 'Function:a.ts:old',
      label: 'Function',
      properties: { name: 'old', filePath: 'a.ts', startLine: 0 },
    },
  ];
  beforeEach(async () => {
    root = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), 'rename-preview-capability-')),
    );
    store = new RenamePreviewPlans();
    await fs.writeFile(path.join(root, 'a.ts'), 'old();');
    plan = {
      symbol: { uid: nodes[0]!.id, name: 'old', filePath: 'a.ts', startLine: 1 },
      new_name: 'newName',
      coverage: {
        name: 'test',
        scope: 'indexed-repository',
        languages: ['typescript'],
        source_file_count: 1,
        limitations: [],
      },
      snapshots: new Map([[path.join(root, 'a.ts'), 'old();']]),
      edits: [{ file_path: 'a.ts', start: 0, length: 3, old_text: 'old', new_text: 'newName' }],
    };
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(root, { recursive: true, force: true });
  });
  const save = () => store.remember(root, plan, nodes, [], ['a.ts']);
  const take = (token: string) => store.take(token, root, plan.symbol, 'newName', nodes, []);

  it('retains independent immutable edit, coverage and snapshot values', async () => {
    const token = await save();
    plan.edits[0]!.new_text = 'unreviewed';
    plan.snapshots.set(path.join(root, 'a.ts'), 'unreviewed();');
    plan.coverage.limitations.push('unreviewed');
    const approved = await take(token);
    expect(approved.edits[0]!.new_text).toBe('newName');
    expect(approved.snapshots.get(path.join(root, 'a.ts'))).toBe('old();');
    expect(approved.coverage.limitations).toEqual([]);
    expect(approved.targets.get(path.join(root, 'a.ts'))).toBe(
      await fs.realpath(path.join(root, 'a.ts')),
    );
  });
  it('rejects an unedited inventory alias of an edited physical file before publishing a token', async () => {
    await fs.symlink(path.join(root, 'a.ts'), path.join(root, 'alias.ts'), 'file');
    await expect(store.remember(root, plan, nodes, [], ['a.ts', 'alias.ts'])).rejects.toMatchObject(
      { code: 'duplicate_file' },
    );
    expect(await fs.readFile(path.join(root, 'a.ts'), 'utf8')).toBe('old();');
  });
  it('normalizes data-only provider classes and compares nested Maps without losing entries', async () => {
    class Config {
      constructor(readonly paths = new Map([['entry', 'a.ts']])) {}
    }
    let current = new Config();
    const version = renameResolutionVersion(current, async () => current);
    await expect(validateRenameResolution(version)).resolves.toBeUndefined();
    current = new Config(new Map([['entry', 'other.ts']]));
    await expect(validateRenameResolution(version)).rejects.toMatchObject({
      code: 'resolution_changed',
    });
  });
  it('consumes a capability when fresh provider configuration fails to load', async () => {
    let failed = false;
    const resolution = renameResolutionVersion(null, async () => {
      if (failed) throw new Error('injected configuration acquisition failure');
      return null;
    });
    const token = await store.remember(root, plan, nodes, [], ['a.ts'], resolution);
    failed = true;
    await expect(take(token)).rejects.toThrow('injected configuration acquisition failure');
    await expect(take(token)).rejects.toMatchObject({ code: 'invalid_plan' });
    expect(await fs.readFile(path.join(root, 'a.ts'), 'utf8')).toBe('old();');
  });
  it('ignores optional context enrichment while preserving stable symbol identity', async () => {
    const enriched = { ...plan.symbol, methodMetadata: { returnType: 'number' } };
    const token = await store.remember(root, { ...plan, symbol: enriched }, nodes, [], ['a.ts']);
    expect((await take(token)).symbol.uid).toBe(plan.symbol.uid);
  });
  it('retains hashes instead of whole text for large unedited semantic evidence', async () => {
    const file = path.join(root, 'evidence.ts');
    const source = '/*' + 'x'.repeat(34 * 1024 * 1024) + '*/';
    await fs.writeFile(file, source);
    plan.snapshots.set(file, source);
    const token = await store.remember(root, plan, nodes, [], await renameSourceInventory(root));
    const retained = await take(token);
    expect(retained.snapshots.size).toBe(1);
    expect(retained.snapshots.has(file)).toBe(false);
    expect(retained.evidence.get(file)).toMatchObject({
      real: file,
      hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(
      [...plan.snapshots.values()].reduce((sum, text) => sum + text.length * 2, 0),
    ).toBeGreaterThan(64 * 1024 * 1024);
    expect([...retained.snapshots.values()].reduce((sum, text) => sum + text.length * 2, 0)).toBe(
      12,
    );
  });
  it('permits only one concurrent application and rejects replay', async () => {
    const token = await save();
    const results = await Promise.allSettled([take(token), take(token)]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({
      reason: { code: 'invalid_plan' },
    });
    await expect(take(token)).rejects.toMatchObject({ code: 'invalid_plan' });
  });
  it('retains and checks existing inventory sources absent from semantic snapshots', async () => {
    const file = path.join(root, 'unindexed.ts');
    await fs.writeFile(file, 'export const unrelated = 1;');
    const sources = await renameSourceInventory(root);
    const token = await store.remember(root, plan, nodes, [], sources);
    const retained = await take(token);
    expect(retained.evidence.get(file)).toMatchObject({
      real: file,
      hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });
    expect(retained.snapshots.has(file)).toBe(false);

    const changed = await store.remember(root, plan, nodes, [], sources);
    await fs.writeFile(file, 'old();');
    await expect(take(changed)).rejects.toMatchObject({ code: 'source_changed' });
  });
  it('checks the final bytes of an oversized unindexed source without retaining its text', async () => {
    const file = path.join(root, 'generated.ts');
    const bytes = 16 * 1024 * 1024;
    const handle = await fs.open(file, 'w');
    await handle.truncate(bytes);
    await handle.close();
    const sources = await renameSourceInventory(root);
    const token = await store.remember(root, plan, nodes, [], sources);
    const retained = await take(token);
    expect(retained.evidence.has(file)).toBe(true);
    expect(retained.snapshots.size).toBe(1);
    const changed = await store.remember(root, plan, nodes, [], sources);
    const update = await fs.open(file, 'r+');
    await update.write(Buffer.from('x'), 0, 1, bytes - 1);
    await update.close();
    await expect(take(changed)).rejects.toMatchObject({ code: 'source_changed' });
  });
  it('rejects expiry and capabilities from another server', async () => {
    const token = await save();
    await expect(
      new RenamePreviewPlans().take(token, root, plan.symbol, plan.new_name, nodes, []),
    ).rejects.toMatchObject({ code: 'invalid_plan' });
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now + 16 * 60_000);
    await expect(take(token)).rejects.toMatchObject({ code: 'invalid_plan' });
  });
  it('bounds retained plans and evicts the oldest capability', async () => {
    const first = await save();
    let last = '';
    for (let count = 0; count < 16; count++) last = await save();
    await expect(take(first)).rejects.toMatchObject({ code: 'invalid_plan' });
    expect(await take(last)).toMatchObject({ new_name: 'newName' });
  });
  it('keeps concurrent preview insertions within the count budget', async () => {
    const tokens = await Promise.all(Array.from({ length: 24 }, save));
    const results = await Promise.allSettled(tokens.map(take));
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(16);
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(8);
  });
  it('refuses oversized retained plans before cloning their source contents', async () => {
    plan.snapshots.set(path.join(root, 'a.ts'), 'x'.repeat(33 * 1024 * 1024));
    await expect(save()).rejects.toMatchObject({ code: 'plan_too_large' });
  });
  it('charges retained provider configuration against the same memory cap', async () => {
    const resolution = renameResolutionVersion(
      new Map([['scope', 'x'.repeat(17 * 1024 * 1024)]]),
      async () => null,
    );
    await expect(store.remember(root, plan, nodes, [], ['a.ts'], resolution)).rejects.toMatchObject(
      { code: 'plan_too_large' },
    );
  });
  it('rejects graph drift independently of unchanged source contents', async () => {
    const token = await save();
    const changed = [...nodes, { ...nodes[0]!, id: 'Function:a.ts:other' }];
    await expect(
      store.take(token, root, plan.symbol, plan.new_name, changed, []),
    ).rejects.toMatchObject({ code: 'stale_graph' });
  });
  it('includes newly added untracked and oversized sources in the inventory', async () => {
    await fs.writeFile(path.join(root, 'untracked.ts'), 'newName();');
    const oversized = await fs.open(path.join(root, 'generated.ts'), 'w');
    await oversized.truncate(16 * 1024 * 1024);
    await oversized.close();
    expect(await renameSourceInventory(root)).toEqual(['a.ts', 'generated.ts', 'untracked.ts']);
  });
  it('rejects newly added filename-only supported sources such as an untracked Rakefile', async () => {
    const token = await save();
    await fs.writeFile(path.join(root, 'Rakefile'), 'task :build do\nend\n');
    expect(await renameSourceInventory(root)).toEqual(['Rakefile', 'a.ts']);
    await expect(take(token)).rejects.toMatchObject({ code: 'source_set_changed' });
  });
  it('adds extensionless shebang scripts but no other extensionless entries (#2707)', async () => {
    await fs.writeFile(path.join(root, 'deploy'), '#!/usr/bin/env python3\ndef deploy(): pass\n');
    await fs.writeFile(path.join(root, 'notes'), 'plain text\n');
    await fs.mkdir(path.join(root, '.target'));
    const kind = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(path.join(root, '.target'), path.join(root, 'linked'), kind);
    expect(await renameSourceInventory(root)).toEqual(['a.ts', 'deploy']);
  });
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'fails the inventory when an extensionless file cannot be opened (#2707)',
    async () => {
      const locked = path.join(root, 'deploy');
      await fs.writeFile(locked, '#!/usr/bin/env python3\n');
      await fs.chmod(locked, 0o000);
      try {
        await expect(renameSourceInventory(root)).rejects.toMatchObject({
          code: 'incomplete_semantics',
          message: expect.stringContaining('deploy'),
        });
      } finally {
        await fs.chmod(locked, 0o644);
      }
    },
  );
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'classifies an unreadable file by the text the index stored for it (#2707)',
    async () => {
      // An analyze that finished before any of these writes.
      const analyzedAt = Date.parse('2026-01-01T00:00:00Z');
      const indexed = (
        filePath: string,
        indexedHead: string,
        analyze: { indexedAtMs?: number } = { indexedAtMs: analyzedAt },
      ) =>
        ({
          id: `File:${filePath}`,
          label: 'File',
          properties: { name: filePath, filePath, indexedHead, ...analyze },
        }) as GraphNode;
      const lock = async (file: string, source: string, mtimeBeforeAnalyze = false) => {
        const target = path.join(root, file);
        await fs.writeFile(target, source);
        if (mtimeBeforeAnalyze) {
          const before = new Date(analyzedAt - 60_000);
          await fs.utimes(target, before, before);
        }
        await fs.chmod(target, 0o000);
      };
      try {
        // Stored as data by an analyze that finished after its last change (as when
        // analyze could read what rename cannot): not a source, so it stays out.
        const data = 'data\n';
        await lock('PG_DATA', data);
        const unchanged = { indexedAtMs: Date.now() + 60_000 };
        const pgData = indexed('PG_DATA', data.slice(0, 256), unchanged);
        expect(await renameSourceInventory(root, [pgData])).toEqual(['a.ts']);
        // Unchanged multibyte, multi-line data. The index keeps search-normalized
        // text (`[\r\n\t]+` folded to one space), so neither its characters nor
        // its bytes measure the file.
        await lock('NOTES', 'café\n\nnoted\n');
        const notes = indexed('NOTES', 'café noted ', unchanged);
        // The size the index reports for it is `size(n.content)`: 11 characters, not 13 bytes.
        notes.properties.indexedContentBytes = 'café noted '.length;
        expect(await renameSourceInventory(root, [pgData, notes])).toEqual(['a.ts']);
        await fs.chmod(path.join(root, 'NOTES'), 0o644);
        // That folding also runs a script's first line into its body: any stored
        // `#!` may be a script, whatever its interpreter word now reads as.
        await lock('flat', '#!/usr/bin/env python3\nfrom x import y\n');
        await expect(
          renameSourceInventory(root, [
            pgData,
            indexed('flat', '#!/usr/bin/env python3 from x import y ', unchanged),
          ]),
        ).rejects.toMatchObject({
          code: 'incomplete_semantics',
          message: expect.stringContaining('flat'),
        });
        await fs.chmod(path.join(root, 'flat'), 0o644);
        // Without the analyze time nothing shows it is unchanged.
        await expect(
          renameSourceInventory(root, [indexed('PG_DATA', data.slice(0, 256), {})]),
        ).rejects.toMatchObject({
          code: 'incomplete_semantics',
          message: expect.stringContaining('PG_DATA'),
        });
        const stale = 'plain data\n';
        const mutated = '#!/usr/bin/env python3\nfrom x import y\n';
        await fs.writeFile(path.join(root, 'mutated'), mutated);
        await fs.chmod(path.join(root, 'mutated'), 0o000);
        await expect(
          renameSourceInventory(root, [indexed('mutated', stale.slice(0, 256))]),
        ).rejects.toMatchObject({
          code: 'incomplete_semantics',
          message: expect.stringMatching(/mutated|changed since/),
        });
        await fs.chmod(path.join(root, 'mutated'), 0o644);
        // Same size as the stored data, but written after analyze: not proven unchanged.
        const sameSize = '#!/usr/bin/env python3\nfrom x import y\n';
        const sameSizeData = 'd'.repeat(Buffer.byteLength(sameSize) - 1) + '\n';
        await lock('resized', sameSize);
        await expect(
          renameSourceInventory(root, [pgData, indexed('resized', sameSizeData)]),
        ).rejects.toMatchObject({
          code: 'incomplete_semantics',
          message: expect.stringContaining('resized'),
        });
        await fs.chmod(path.join(root, 'resized'), 0o644);
        // The same rewrite with its mtime set back before analyze (touch -d): the
        // change time cannot be set back, so it still shows the write.
        await lock('backdated', sameSize, true);
        await expect(
          renameSourceInventory(root, [pgData, indexed('backdated', sameSizeData)]),
        ).rejects.toMatchObject({
          code: 'incomplete_semantics',
          message: expect.stringContaining('backdated'),
        });
        await fs.chmod(path.join(root, 'backdated'), 0o644);
        // Empty and unchanged since analyze read it: nothing to refer to, whatever
        // head was stored ('' is also stored for a file analyze could not read).
        await lock('empty', '');
        // (The scripts earlier cases made readable are sources; the empty file is not.)
        expect(
          await renameSourceInventory(root, [pgData, indexed('empty', '', unchanged)]),
        ).not.toContain('empty');
        await fs.chmod(path.join(root, 'empty'), 0o644);
        // Stored as a script, or not stored at all: it cannot be left out.
        await lock('deploy', '#!/usr/bin/env python3\n');
        for (const stored of ['#!/usr/bin/env python3 ', '']) {
          const nodes = [pgData, ...(stored ? [indexed('deploy', stored)] : [])];
          await expect(renameSourceInventory(root, nodes)).rejects.toMatchObject({
            code: 'incomplete_semantics',
            message: expect.stringContaining('deploy'),
          });
        }
      } finally {
        for (const file of ['PG_DATA', 'NOTES', 'flat', 'resized', 'backdated', 'deploy', 'empty'])
          await fs.chmod(path.join(root, file), 0o644).catch(() => {});
      }
    },
  );
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'fails the inventory when a script sits in a directory it cannot enter (#2707)',
    async () => {
      // Listed by the walker, but its type cannot be checked: not proven to be data.
      const scripts = path.join(root, 'scripts');
      await fs.mkdir(scripts);
      await fs.writeFile(path.join(scripts, 'run'), '#!/usr/bin/env python3\n');
      await fs.chmod(scripts, 0o644);
      try {
        await expect(renameSourceInventory(root)).rejects.toMatchObject({
          code: 'incomplete_semantics',
          message: expect.stringContaining('scripts/run'),
        });
        // Even stored as same-size data by a later analyze: without a stat, its
        // change time cannot show that it is unchanged.
        const stored = 'd'.repeat(Buffer.byteLength('#!/usr/bin/env python3\n') - 1) + '\n';
        const node = {
          id: 'File:scripts/run',
          label: 'File',
          properties: {
            name: 'run',
            filePath: 'scripts/run',
            indexedHead: stored,
            indexedAtMs: Date.now() + 60_000,
          },
        } as GraphNode;
        await expect(renameSourceInventory(root, [node])).rejects.toMatchObject({
          code: 'incomplete_semantics',
          message: expect.stringContaining('scripts/run'),
        });
      } finally {
        await fs.chmod(scripts, 0o755);
      }
    },
  );
  it.skipIf(process.platform === 'win32')(
    'ignores looping and broken extensionless symlinks, like the walker (#2707)',
    async () => {
      await fs.symlink('loop', path.join(root, 'loop'));
      await fs.symlink('a.ts/child', path.join(root, 'notdir'));
      await fs.writeFile(path.join(root, 'deploy'), '#!/usr/bin/env python3\n');
      expect(await renameSourceInventory(root)).toEqual(['a.ts', 'deploy']);
    },
  );
  it.skipIf(process.platform === 'win32')(
    'does not open an extensionless FIFO, which would block (#2707)',
    async () => {
      execFileSync('mkfifo', [path.join(root, 'pipe')]);
      await fs.writeFile(path.join(root, 'deploy'), '#!/usr/bin/env python3\n');
      expect(await renameSourceInventory(root)).toEqual(['a.ts', 'deploy']);
    },
    10_000,
  );
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'does not trust the indexed text of an unreadable script behind a retargeted link (#2707)',
    async () => {
      const target = path.join(root, 'target');
      await fs.writeFile(target, 'data');
      await fs.chmod(target, 0);
      await delay(20);
      const link = path.join(root, 'deploy');
      await fs.symlink('target', link);
      const { ctimeMs } = await fs.lstat(link);
      await expect(extensionlessHead(link, 'deploy', 'data', ctimeMs + 1)).resolves.toBe('');
      await expect(extensionlessHead(link, 'deploy', 'data', ctimeMs)).rejects.toThrow();
    },
  );
  it('reads only the head of a large extensionless file (#2707)', async () => {
    const big = await fs.open(path.join(root, 'big-script'), 'w');
    await big.write('#!/usr/bin/env python3\n');
    await big.truncate(4 * 1024 * 1024);
    await big.close();
    // FileHandle is not exported as a class; reach its prototype through a handle.
    const probe = await fs.open(path.join(root, 'a.ts'), 'r');
    const handle = Object.getPrototypeOf(probe) as FileHandle;
    await probe.close();
    const handleRead = vi.spyOn(handle, 'read');
    const handleReadFile = vi.spyOn(handle, 'readFile');
    const readFile = vi.spyOn(fs, 'readFile');
    vi.mocked(createReadStream).mockClear();
    try {
      expect(await renameSourceInventory(root)).toEqual(['a.ts', 'big-script']);
      const reads = await Promise.all(handleRead.mock.results.map((result) => result.value));
      expect(reads.reduce((total, { bytesRead }) => total + bytesRead, 0)).toBeLessThan(1024);
      expect(handleReadFile).not.toHaveBeenCalled();
      expect(
        vi
          .mocked(createReadStream)
          .mock.calls.filter(([file]) => String(file).endsWith('big-script')),
      ).toEqual([]);
      expect(readFile.mock.calls.filter(([file]) => String(file).endsWith('big-script'))).toEqual(
        [],
      );
    } finally {
      vi.restoreAllMocks();
    }
  });
  it('rejects a changed physical target with identical source bytes', async () => {
    for (const directory of ['.first', '.second']) {
      await fs.mkdir(path.join(root, directory));
      await fs.writeFile(path.join(root, directory, 'a.ts'), 'old();');
    }
    const link = path.join(root, 'linked');
    const kind = process.platform === 'win32' ? 'junction' : 'dir';
    await fs.symlink(path.join(root, '.first'), link, kind);
    plan.snapshots = new Map([[path.join(link, 'a.ts'), 'old();']]);
    plan.edits[0]!.file_path = 'linked/a.ts';
    const unchanged = await store.remember(
      root,
      plan,
      nodes,
      [],
      await renameSourceInventory(root),
    );
    expect((await take(unchanged)).targets.get(path.join(link, 'a.ts'))).toBe(
      await fs.realpath(path.join(link, 'a.ts')),
    );
    const token = await store.remember(root, plan, nodes, [], await renameSourceInventory(root));
    await fs.unlink(link);
    await fs.symlink(path.join(root, '.second'), link, kind);
    await expect(take(token)).rejects.toMatchObject({ code: 'source_changed' });
  });
});
