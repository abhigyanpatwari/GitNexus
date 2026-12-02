/**
 * #2707: an extensionless file that cannot be read may be a shebang script that
 * refers to the renamed symbol, so a rename must not silently plan without it.
 * Data and binary files stay out of scope when readable, or when unreadable and
 * the index still matches (stored head and body size, or a binary snapshot).
 * A data file that became a script since analyze must fail closed if unreadable.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { closeLbug, executeQuery, initLbug } from '../../src/core/lbug/lbug-adapter.js';
import { LocalBackend } from '../../src/mcp/local/local-backend.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { getStoragePaths } from '../../src/storage/repo-manager.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

interface RenamePreview {
  status: string;
  code?: string;
  error?: string;
  total_edits: number;
  plan_token?: string;
}

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

/** Analyzes `sources` into a real index; previews renames as the MCP tool does. */
async function indexedRepo(sources: Record<string, string | Buffer>) {
  const temp = await createTempDir();
  cleanups.push(() => temp.cleanup());
  const root = await fs.realpath(temp.dbPath);
  vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
  vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
  vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
  vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
  vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
  const repo = path.join(root, 'app');
  for (const [file, source] of Object.entries({ '.gitignore': '.gitnexus/\n', ...sources })) {
    await fs.mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await fs.writeFile(path.join(repo, file), source);
  }
  initGitRepo(repo);
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
  commitAll(repo, 'app');
  const analyze = () =>
    runFullAnalysis(
      repo,
      { skipAgentsMd: true, skipSkills: true, skipFts: true, registryName: 'app' },
      { onProgress: () => {} },
    );
  await analyze();
  let backend = new LocalBackend();
  expect(await backend.init()).toBe(true);
  return {
    /** Re-runs analyze; returns its error, if any, instead of throwing. */
    async reanalyze(): Promise<unknown> {
      const error = await analyze().then(
        () => undefined,
        (failure: unknown) => failure,
      );
      backend = new LocalBackend();
      expect(await backend.init()).toBe(true);
      return error;
    },
    async symbolId(name: string, filePath: string): Promise<string> {
      await initLbug(getStoragePaths(repo).lbugPath, { skipFts: true });
      try {
        const rows = await executeQuery(
          `MATCH (n) WHERE n.name = '${name}' AND n.filePath = '${filePath}' RETURN n.id AS id`,
        );
        return String(rows[0]!.id);
      } finally {
        await closeLbug();
      }
    },
    async preview(uid: string): Promise<RenamePreview> {
      return (await backend.callTool('rename', {
        repo: 'app',
        symbol_uid: uid,
        new_name: 'renamed',
        dry_run: true,
      })) as RenamePreview;
    },
    async apply(uid: string, planToken: string | undefined): Promise<RenamePreview> {
      return (await backend.callTool('rename', {
        repo: 'app',
        symbol_uid: uid,
        new_name: 'renamed',
        dry_run: false,
        plan_token: planToken,
      })) as RenamePreview;
    },
    async write(file: string, source: string): Promise<void> {
      await fs.writeFile(path.join(repo, file), source);
    },
    async lock(file: string): Promise<void> {
      const absolute = path.join(repo, file);
      await fs.chmod(absolute, 0o000);
      cleanups.push(() => fs.chmod(absolute, 0o644));
    },
  };
}

const skipUnlessPermissionsApply = process.platform === 'win32' || process.getuid?.() === 0;

it.skipIf(skipUnlessPermissionsApply)(
  'fails closed when an indexed shebang script becomes unreadable (#2707)',
  async () => {
    const app = await indexedRepo({
      'model.py': 'def target():\n    return 1\n',
      'scripts/deploy': '#!/usr/bin/env python3\nfrom model import target\n',
      'scripts/data': 'unrelated data\n',
      'scripts/tool': Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00]),
    });
    const uid = await app.symbolId('target', 'model.py');

    // Readable data and binary files are not sources: the definition and the
    // script's import are the only edits.
    expect(await app.preview(uid)).toMatchObject({ status: 'success', total_edits: 2 });

    // The script becomes unreadable: no plan may silently skip it.
    await app.lock('scripts/deploy');
    expect(await app.preview(uid)).toMatchObject({
      status: 'error',
      code: 'incomplete_semantics',
      error: expect.stringContaining('scripts/deploy (EACCES)'),
      total_edits: 0,
    });
  },
  120_000,
);

it.skipIf(skipUnlessPermissionsApply)(
  'fails closed for an unreadable script whose references the index did not resolve (#2707)',
  async () => {
    // The call in `scripts/run` leaves no edge in the index, so nothing but the
    // file itself says it is a source.
    const app = await indexedRepo({
      'lib/helpers.rb': 'def helper\n  1\nend\n',
      'scripts/run': '#!/usr/bin/env ruby\nhelper\n',
    });
    const uid = await app.symbolId('helper', 'lib/helpers.rb');

    await app.lock('scripts/run');
    expect(await app.preview(uid)).toMatchObject({
      status: 'error',
      code: 'incomplete_semantics',
      error: expect.stringContaining('scripts/run (EACCES)'),
      total_edits: 0,
    });
  },
  120_000,
);

const laterScript = '#!/usr/bin/env python3\nfrom model import target\n';

it.skipIf(skipUnlessPermissionsApply).each([
  ['a different', 'unrelated data\n'],
  ['the same', 'd'.repeat(Buffer.byteLength(laterScript) - 1) + '\n'],
])(
  'fails when a data file became a script of %s size since analyze and is unreadable (#2707)',
  async (_size, indexedData) => {
    const app = await indexedRepo({
      'model.py': 'def target():\n    return 1\n',
      'scripts/run': indexedData,
    });
    const uid = await app.symbolId('target', 'model.py');

    await app.write('scripts/run', laterScript);
    await app.lock('scripts/run');
    expect(await app.preview(uid)).toMatchObject({
      status: 'error',
      code: 'incomplete_semantics',
      error: expect.stringContaining('scripts/run'),
      total_edits: 0,
    });
  },
  120_000,
);

it.skipIf(skipUnlessPermissionsApply)(
  'still fails after a re-analyze that could not read the rewritten file (#2707)',
  async () => {
    const app = await indexedRepo({
      'model.py': 'def target():\n    return 1\n',
      'scripts/run': 'd'.repeat(Buffer.byteLength(laterScript) - 1) + '\n',
    });
    const uid = await app.symbolId('target', 'model.py');

    await app.write('scripts/run', laterScript);
    await app.lock('scripts/run');
    // Whether analyze refuses the unreadable file or finishes, no plan may skip it.
    await app.reanalyze();
    expect(await app.preview(uid)).toMatchObject({
      status: 'error',
      code: 'incomplete_semantics',
      error: expect.stringContaining('scripts/run'),
      total_edits: 0,
    });
  },
  120_000,
);

it.skipIf(skipUnlessPermissionsApply)(
  'keeps unreadable data and binary files out of scope by their indexed text (#2707)',
  async () => {
    const app = await indexedRepo({
      'model.py': 'def target():\n    return 1\n',
      'scripts/deploy': '#!/usr/bin/env python3\nfrom model import target\n',
      'scripts/data': 'unrelated data\n',
      'scripts/tool': Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x07, 0x00]),
    });
    const uid = await app.symbolId('target', 'model.py');

    // The index stored them as data and binary at analyze time.
    await app.lock('scripts/data');
    await app.lock('scripts/tool');
    const preview = await app.preview(uid);
    expect(preview).toMatchObject({ status: 'success', total_edits: 2 });
    expect(await app.apply(uid, preview.plan_token)).toMatchObject({
      status: 'success',
      applied: true,
    });
  },
  120_000,
);

it.skipIf(skipUnlessPermissionsApply)(
  'fails closed for an unreadable file the index has no text for (#2707)',
  async () => {
    const app = await indexedRepo({ 'model.py': 'def target():\n    return 1\n' });
    const uid = await app.symbolId('target', 'model.py');

    // Added after analyze: nothing says it is not a script.
    await app.write('later', 'unrelated data\n');
    await app.lock('later');
    expect(await app.preview(uid)).toMatchObject({
      status: 'error',
      code: 'incomplete_semantics',
      error: expect.stringContaining('later (EACCES)'),
      total_edits: 0,
    });
  },
  120_000,
);
