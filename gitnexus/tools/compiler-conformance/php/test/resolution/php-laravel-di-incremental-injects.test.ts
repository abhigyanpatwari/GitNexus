/**
 * Laravel DI: persisted INJECTS retarget/remove when only the service provider changes.
 */
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  restoreEnv,
  stubEnv,
} from '../../../support/fixtures.js';
import { closeLbug } from '../../../../../dist/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../../../../dist/core/run-analyze.js';
import { readInjectTargetNames } from '../../../../../test/helpers/incremental-test-repo.js';
import {
  laravelDiCoreFiles,
  providerRemoveRegister,
  providerRetargetRegister,
} from './laravel-di-fixture.js';

const OPTIONS = { skipAgentsMd: true, skipSkills: true, skipFts: true };
const CALLBACKS = { onProgress: () => {} };

function initGitRepo(target: string): void {
  execFileSync('git', ['init', '-q'], { cwd: target });
  execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: target });
  execFileSync('git', ['config', 'user.name', 'test'], { cwd: target });
  execFileSync('git', ['config', 'user.email', 't@t'], { cwd: target });
}

function commitAll(cwd: string, message: string): void {
  execFileSync('git', ['add', '-A'], { cwd, stdio: 'pipe' });
  execFileSync('git', ['commit', '-q', '-m', message], { cwd, stdio: 'pipe' });
}

function writeFiles(target: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(target, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

function makePairedRepos(temp: string): { repo: string; coldRepo: string } {
  const repo = path.join(temp, `repo-${randomUUID()}`);
  const coldRepo = path.join(temp, `cold-${randomUUID()}`);
  for (const root of [repo, coldRepo]) {
    writeFiles(root, { ...laravelDiCoreFiles, '.gitignore': '.gitnexus/\n' });
    initGitRepo(root);
    commitAll(root, 'initial laravel di layout');
  }
  return { repo, coldRepo };
}

describe('Laravel DI persisted INJECTS (#3941)', () => {
  let temp = '';

  beforeAll(() => {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'php-laravel-di-inc-'));
    stubEnv('GITNEXUS_HOME', path.join(temp, 'home'));
    stubEnv('GITNEXUS_STORAGE_PATH', undefined);
    stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
    stubEnv('GITNEXUS_SHARED_STORE', 'off');
    stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');
    stubEnv('GITNEXUS_WORKER_READY_TIMEOUT_MS', '60000');
  });

  afterEach(async () => {
    await closeLbug().catch(() => {});
  });

  afterAll(() => {
    restoreEnv();
    if (temp !== undefined) fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  });

  async function expectColdParity(
    repo: string,
    coldRepo: string,
    expected: string[],
  ): Promise<void> {
    await runFullAnalysis(coldRepo, { ...OPTIONS, force: true, useParseCache: false }, CALLBACKS);
    const cold = await readInjectTargetNames(coldRepo, 'app/Report.php', 'Report');
    expect(cold).toEqual(expected);
    expect(await readInjectTargetNames(repo, 'app/Report.php', 'Report')).toEqual(cold);
  }

  it('retargets INJECTS when the provider register() binding changes', async () => {
    const { repo, coldRepo } = makePairedRepos(temp);
    await runFullAnalysis(repo, OPTIONS, CALLBACKS);
    await expectColdParity(repo, coldRepo, ['Audit']);

    const rel = 'app/Providers/AppServiceProvider.php';
    for (const root of [repo, coldRepo]) {
      fs.writeFileSync(path.join(root, rel), providerRetargetRegister, 'utf8');
      commitAll(root, 'retarget Logger binding to Debug');
    }
    const edited = await runFullAnalysis(repo, OPTIONS, CALLBACKS);
    expect(edited.incrementalStats).toMatchObject({ writeMode: 'incremental' });
    await expectColdParity(repo, coldRepo, ['Debug']);
  }, 180_000);

  it('removes INJECTS when the provider drops the binding', async () => {
    const { repo, coldRepo } = makePairedRepos(temp);
    await runFullAnalysis(repo, OPTIONS, CALLBACKS);
    await expectColdParity(repo, coldRepo, ['Audit']);

    const rel = 'app/Providers/AppServiceProvider.php';
    for (const root of [repo, coldRepo]) {
      fs.writeFileSync(path.join(root, rel), providerRemoveRegister, 'utf8');
      commitAll(root, 'remove Logger binding');
    }
    const edited = await runFullAnalysis(repo, OPTIONS, CALLBACKS);
    expect(edited.incrementalStats).toMatchObject({ writeMode: 'incremental' });
    await expectColdParity(repo, coldRepo, []);
  }, 180_000);
});
