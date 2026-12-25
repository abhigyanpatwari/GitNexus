/**
 * Bundled analyze (no vendor/) → persisted graph → reopen/incremental parity for
 * Laravel queue destinations. Fixture owner: this file (`test/fixtures/laravel-queue-mini`).
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { SupportedLanguages } from '../../src/config/supported-languages.js';
import { closeLbug, executeQuery, initLbug } from '../../src/core/lbug/lbug-adapter.js';
import { runFullAnalysis } from '../../src/core/run-analyze.js';
import { isLanguageAvailable } from '../../src/core/tree-sitter/parser-loader.js';
import { getStoragePaths, loadMeta } from '../../src/storage/repo-manager.js';
import { commitAll, initGitRepo } from '../helpers/temp-git-repo.js';
import { createTempDir } from '../helpers/test-db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_SRC = path.resolve(__dirname, '../fixtures/laravel-queue-mini');
const phpAvailable = isLanguageAvailable(SupportedLanguages.PHP);

const QUEUE_EDGE_QUERY = `
MATCH (src)-[r:CodeRelation]->(d:Destination)
WHERE r.type IN ['PUBLISHES_TO', 'CONSUMES_FROM']
  AND r.reason STARTS WITH 'laravel-queue:'
  AND src.filePath IS NOT NULL
RETURN src.id AS sourceId, src.filePath AS filePath, r.type AS edgeType,
       d.broker AS broker, d.address AS address, r.reason AS reason
ORDER BY sourceId, reason`;

const EVENT_EDGE_QUERY = `
MATCH (src)-[r:CodeRelation]->(d:Destination)
WHERE r.type IN ['PUBLISHES_TO', 'CONSUMES_FROM']
  AND r.reason STARTS WITH 'laravel-event:'
  AND src.filePath IS NOT NULL
RETURN src.id AS sourceId, src.filePath AS filePath, r.type AS edgeType,
       d.broker AS broker, d.address AS address, r.reason AS reason
ORDER BY sourceId, reason`;

async function readGraphEdges(repoPath: string, cypher: string): Promise<string[]> {
  await initLbug(getStoragePaths(repoPath).lbugPath, { skipFts: true });
  try {
    const rows = await executeQuery(cypher);
    return rows.map(
      (row) =>
        `${String(row.edgeType)}:${String(row.sourceId)}:${String(row.filePath)}:${String(row.broker)}:${String(row.address)}:${String(row.reason)}`,
    );
  } finally {
    await closeLbug();
  }
}

async function copyFixture(targetRoot: string): Promise<void> {
  await fs.cp(FIXTURE_SRC, targetRoot, {
    recursive: true,
    filter: (src) => !src.includes('node_modules'),
  });
}

describe.skipIf(!phpAvailable)('Laravel queue destinations — persisted analyze', () => {
  const analyzeOptions = {
    skipAgentsMd: true,
    skipSkills: true,
    skipFts: true,
  } as const;

  it('materializes queue publish and handle consumer without vendor/', async () => {
    const temp = await createTempDir('gitnexus-test-laravel-queue-analyze-');
    try {
      const root = await fs.realpath(temp.dbPath);
      vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
      vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
      vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
      vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
      vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');

      const repo = path.join(root, 'repo');
      await copyFixture(repo);
      initGitRepo(repo);
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
      commitAll(repo, 'init laravel queue fixture');

      await runFullAnalysis(repo, analyzeOptions, { onProgress: () => {} });

      const edges = await readGraphEdges(repo, QUEUE_EDGE_QUERY);
      expect(
        edges.filter((line) =>
          /^PUBLISHES_TO:Method:app\/Dispatch\.php:Dispatch\.run#\d+:app\/Dispatch\.php:laravel-queue:\["","redis"\]:Emails:laravel-queue:publish:App\.Jobs\.SendEmail$/.test(
            line,
          ),
        ),
        'missing laravel-queue:publish:App.Jobs.SendEmail edge',
      ).toHaveLength(1);
      expect(edges).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /^PUBLISHES_TO:Method:app\/Dispatch\.php:Dispatch\.run#\d+:app\/Dispatch\.php:laravel-queue:\["","redis"\]:Emails:laravel-queue:publish:App\.Jobs\.SendEmail$/,
          ),
          expect.stringMatching(
            /^CONSUMES_FROM:Method:app\/Jobs\/SendEmail\.php:SendEmail\.handle#\d+:app\/Jobs\/SendEmail\.php:laravel-queue:\["","redis"\]:Emails:laravel-queue:handle:App\.Jobs\.SendEmail:redis:Emails$/,
          ),
        ]),
      );
      expect(edges.some((line) => line.includes('plain-nested/'))).toBe(false);

      const events = await readGraphEdges(repo, EVENT_EDGE_QUERY);
      expect(events).toEqual(
        expect.arrayContaining([
          expect.stringMatching(
            /^PUBLISHES_TO:Method:app\/EventDispatch\.php:EventDispatch\.run#\d+:app\/EventDispatch\.php:laravel-event:\.::app\.events\.ordershipped:laravel-event:dispatch$/,
          ),
          expect.stringMatching(
            /^CONSUMES_FROM:Method:app\/Listeners\/ShipNotification\.php:ShipNotification\.handle#\d+:app\/Listeners\/ShipNotification\.php:laravel-event:\.::app\.events\.ordershipped:laravel-event:listen:App\.Listeners\.ShipNotification$/,
          ),
        ]),
      );

      expect(await loadMeta(getStoragePaths(repo).storagePath)).not.toBeNull();

      const reopen = await runFullAnalysis(repo, analyzeOptions, { onProgress: () => {} });
      expect(reopen.alreadyUpToDate).toBe(true);
      expect(reopen.pipelineResult).toBeUndefined();
      expect(await readGraphEdges(repo, QUEUE_EDGE_QUERY)).toEqual(edges);
      expect(await readGraphEdges(repo, EVENT_EDGE_QUERY)).toEqual(events);

      const warm = await runFullAnalysis(
        repo,
        { ...analyzeOptions, force: true },
        { onProgress: () => {} },
      );
      expect(warm.pipelineResult).toBeDefined();
      expect(warm.pipelineResult?.parseCacheHitFileCount).toBeGreaterThan(0);
      expect(warm.pipelineResult?.reparsedFileCount).toBe(0);
      expect(await readGraphEdges(repo, QUEUE_EDGE_QUERY)).toEqual(edges);
      expect(await readGraphEdges(repo, EVENT_EDGE_QUERY)).toEqual(events);
    } finally {
      await closeLbug();
      vi.unstubAllEnvs();
      await temp.cleanup();
    }
  }, 120_000);

  it('drops all queue edges after incremental dispatch removal and matches cold rebuild', async () => {
    const temp = await createTempDir('gitnexus-test-laravel-queue-incr-');
    try {
      const root = await fs.realpath(temp.dbPath);
      vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
      vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
      vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
      vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
      vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');

      const incremental = path.join(root, 'incremental');
      const cold = path.join(root, 'cold');
      for (const target of [incremental, cold]) {
        await copyFixture(target);
        initGitRepo(target);
        execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: target });
        commitAll(target, 'baseline');
      }

      await runFullAnalysis(incremental, analyzeOptions, { onProgress: () => {} });
      expect((await readGraphEdges(incremental, QUEUE_EDGE_QUERY)).length).toBeGreaterThan(0);

      await fs.unlink(path.join(incremental, 'app/Dispatch.php'));
      await fs.unlink(path.join(cold, 'app/Dispatch.php'));
      commitAll(incremental, 'remove dispatch');
      commitAll(cold, 'remove dispatch');

      const incr = await runFullAnalysis(incremental, analyzeOptions, { onProgress: () => {} });
      expect(incr.incrementalStats).toMatchObject({ writeMode: 'incremental' });
      expect(await readGraphEdges(incremental, QUEUE_EDGE_QUERY)).toEqual([]);

      await runFullAnalysis(
        cold,
        { ...analyzeOptions, force: true, useParseCache: false },
        { onProgress: () => {} },
      );
      expect(await readGraphEdges(cold, QUEUE_EDGE_QUERY)).toEqual([]);
    } finally {
      await closeLbug();
      vi.unstubAllEnvs();
      await temp.cleanup();
    }
  }, 180_000);

  it('adds new queue edges after incremental dispatch addition and matches cold rebuild', async () => {
    const temp = await createTempDir('gitnexus-test-laravel-queue-incr-add-');
    try {
      const root = await fs.realpath(temp.dbPath);
      vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
      vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
      vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
      vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
      vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');

      const incremental = path.join(root, 'incremental');
      const cold = path.join(root, 'cold');
      for (const target of [incremental, cold]) {
        await copyFixture(target);
        initGitRepo(target);
        execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: target });
        commitAll(target, 'baseline');
      }

      await runFullAnalysis(incremental, analyzeOptions, { onProgress: () => {} });

      const smsJob = `<?php\nnamespace App\\Jobs;\nuse Illuminate\\Bus\\Queueable;\nuse Illuminate\\Contracts\\Queue\\ShouldQueue;\nuse Illuminate\\Foundation\\Bus\\Dispatchable;\nclass SendSms implements ShouldQueue {\n  use Dispatchable;\n  use Queueable;\n  public function handle(): void {}\n}\n`;
      const smsDispatch = `<?php\nnamespace App;\nuse App\\Jobs\\SendSms;\nclass SmsDispatch {\n  public function send(): void {\n    SendSms::dispatch()->onQueue('Sms');\n  }\n}\n`;
      for (const target of [incremental, cold]) {
        await fs.writeFile(path.join(target, 'app/Jobs/SendSms.php'), smsJob);
        await fs.writeFile(path.join(target, 'app/SmsDispatch.php'), smsDispatch);
        commitAll(target, 'add sms job');
      }

      const incr = await runFullAnalysis(incremental, analyzeOptions, { onProgress: () => {} });
      expect(incr.incrementalStats).toMatchObject({ writeMode: 'incremental' });
      const incrEdges = await readGraphEdges(incremental, QUEUE_EDGE_QUERY);
      expect(incrEdges.length).toBeGreaterThanOrEqual(4);
      expect(incrEdges.some((e) => e.includes('App.Jobs.SendSms:redis:Sms'))).toBe(true);

      await runFullAnalysis(
        cold,
        { ...analyzeOptions, force: true, useParseCache: false },
        { onProgress: () => {} },
      );
      expect(incrEdges).toEqual(await readGraphEdges(cold, QUEUE_EDGE_QUERY));
    } finally {
      await closeLbug();
      vi.unstubAllEnvs();
      await temp.cleanup();
    }
  }, 180_000);

  it('updates queue edges after incremental job rename and matches cold rebuild', async () => {
    const temp = await createTempDir('gitnexus-test-laravel-queue-incr-rename-');
    try {
      const root = await fs.realpath(temp.dbPath);
      vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
      vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
      vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
      vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
      vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');

      const incremental = path.join(root, 'incremental');
      const cold = path.join(root, 'cold');
      for (const target of [incremental, cold]) {
        await copyFixture(target);
        initGitRepo(target);
        execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: target });
        commitAll(target, 'baseline');
      }

      await runFullAnalysis(incremental, analyzeOptions, { onProgress: () => {} });

      const renamedJob = `<?php\nnamespace App\\Jobs;\nuse Illuminate\\Bus\\Queueable;\nuse Illuminate\\Contracts\\Queue\\ShouldQueue;\nuse Illuminate\\Foundation\\Bus\\Dispatchable;\nclass SendMail implements ShouldQueue {\n  use Dispatchable;\n  use Queueable;\n  public function handle(): void {}\n}\n`;
      const updatedDispatch = `<?php\nnamespace App;\nuse App\\EventDispatch;\nuse App\\Jobs\\SendMail;\nclass Dispatch {\n  public function run(): void {\n    SendMail::dispatch()->onQueue('Emails');\n    (new EventDispatch())->run();\n  }\n}\n`;
      for (const target of [incremental, cold]) {
        await fs.unlink(path.join(target, 'app/Jobs/SendEmail.php'));
        await fs.writeFile(path.join(target, 'app/Jobs/SendMail.php'), renamedJob);
        await fs.writeFile(path.join(target, 'app/Dispatch.php'), updatedDispatch);
        commitAll(target, 'rename SendEmail to SendMail');
      }

      const incr = await runFullAnalysis(incremental, analyzeOptions, { onProgress: () => {} });
      expect(incr.incrementalStats).toMatchObject({ writeMode: 'incremental' });
      const incrQueue = await readGraphEdges(incremental, QUEUE_EDGE_QUERY);
      const incrEvents = await readGraphEdges(incremental, EVENT_EDGE_QUERY);
      expect(incrQueue.length).toBeGreaterThanOrEqual(2);
      expect(incrQueue.some((e) => e.includes('App.Jobs.SendMail'))).toBe(true);
      expect(incrQueue.some((e) => e.includes('App.Jobs.SendEmail'))).toBe(false);

      await runFullAnalysis(
        cold,
        { ...analyzeOptions, force: true, useParseCache: false },
        { onProgress: () => {} },
      );
      expect(incrQueue).toEqual(await readGraphEdges(cold, QUEUE_EDGE_QUERY));
      expect(incrEvents).toEqual(await readGraphEdges(cold, EVENT_EDGE_QUERY));
    } finally {
      await closeLbug();
      vi.unstubAllEnvs();
      await temp.cleanup();
    }
  }, 180_000);

  it('omits laravel-queue edges for a second non-admitted app in the same repo', async () => {
    const temp = await createTempDir('gitnexus-test-laravel-queue-negative-');
    try {
      const root = await fs.realpath(temp.dbPath);
      vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
      vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
      vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
      vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
      vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');

      const repo = path.join(root, 'repo');
      await copyFixture(repo);
      initGitRepo(repo);
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
      commitAll(repo, 'init with plain-nested sibling');

      await runFullAnalysis(repo, analyzeOptions, { onProgress: () => {} });
      const edges = await readGraphEdges(repo, QUEUE_EDGE_QUERY);
      expect(edges.some((line) => line.includes('plain-nested'))).toBe(false);
      expect(edges.length).toBeGreaterThan(0);
    } finally {
      await closeLbug();
      vi.unstubAllEnvs();
      await temp.cleanup();
    }
  }, 120_000);

  it('removes both queue edge types after config-only async revocation', async () => {
    const temp = await createTempDir('gitnexus-test-laravel-queue-config-incr-');
    try {
      const root = await fs.realpath(temp.dbPath);
      vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
      vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
      vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
      vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
      vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');

      const repo = path.join(root, 'repo');
      await copyFixture(repo);
      initGitRepo(repo);
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
      commitAll(repo, 'baseline');

      await runFullAnalysis(repo, analyzeOptions, { onProgress: () => {} });
      expect((await readGraphEdges(repo, QUEUE_EDGE_QUERY)).length).toBeGreaterThan(0);

      await fs.writeFile(
        path.join(repo, 'config/queue.php'),
        `<?php\nreturn ['default' => 'sync_alias', 'connections' => ['sync_alias' => ['driver' => 'sync']]];\n`,
      );
      commitAll(repo, 'sync-only queue config');

      const incr = await runFullAnalysis(repo, analyzeOptions, { onProgress: () => {} });
      expect(incr.incrementalStats).toMatchObject({ writeMode: 'incremental' });
      expect(await readGraphEdges(repo, QUEUE_EDGE_QUERY)).toEqual([]);
    } finally {
      await closeLbug();
      vi.unstubAllEnvs();
      await temp.cleanup();
    }
  }, 180_000);

  it('isolates multi-app queues/listeners, filters non-jobs and cross-file shadowed event(), and honors config/app.php providers', async () => {
    const temp = await createTempDir('gitnexus-test-laravel-multi-app-');
    try {
      const root = await fs.realpath(temp.dbPath);
      vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
      vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
      vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
      vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
      vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');

      const repo = path.join(root, 'repo');
      await copyFixture(repo);

      // Switch root app to Laravel 10 config/app.php with 'providers' + unrelated 'aliases'.
      await fs.unlink(path.join(repo, 'bootstrap/providers.php'));
      await fs.writeFile(
        path.join(repo, 'config/app.php'),
        `<?php
return [
  'name' => 'RootApp',
  'aliases' => [
    'Ignored' => App\\Providers\\IgnoredProvider::class,
  ],
  'providers' => [
    App\\Providers\\EventServiceProvider::class,
  ],
];
`,
      );
      await fs.writeFile(
        path.join(repo, 'app/Providers/IgnoredProvider.php'),
        `<?php
namespace App\\Providers;
use App\\Events\\OrderShipped;
use App\\Listeners\\IgnoredListener;
use Illuminate\\Foundation\\Support\\Providers\\EventServiceProvider as ServiceProvider;
class IgnoredProvider extends ServiceProvider {
  protected $listen = [OrderShipped::class => [IgnoredListener::class]];
}
`,
      );
      await fs.writeFile(
        path.join(repo, 'app/Listeners/IgnoredListener.php'),
        `<?php\nnamespace App\\Listeners;\nclass IgnoredListener {\n  public function handle(): void {}\n}\n`,
      );
      // Cross-file shadowed event() helper in namespace App, plus explicit \event() still emitted.
      await fs.writeFile(
        path.join(repo, 'app/helpers.php'),
        `<?php\nnamespace App;\nif (!function_exists('App\\\\event')) {\n  function event($e) {}\n}\n`,
      );
      await fs.writeFile(
        path.join(repo, 'app/EventDispatch.php'),
        `<?php\nnamespace App;\nuse App\\Events\\OrderShipped;\nclass EventDispatch {\n  public function runShadowed(): void {\n    event(new OrderShipped());\n  }\n  public function runExplicit(): void {\n    \\event(new OrderShipped());\n  }\n}\n`,
      );
      // Non-job class dispatch must not emit PUBLISHES_TO.
      await fs.writeFile(
        path.join(repo, 'app/NonJob.php'),
        `<?php\nnamespace App;\nclass NonJob {\n  public static function dispatch() { return new self(); }\n  public function handle(): void {}\n}\n`,
      );
      await fs.writeFile(
        path.join(repo, 'app/Dispatch.php'),
        `<?php\nnamespace App;\nuse App\\Jobs\\SendEmail;\nclass Dispatch {\n  public function run(): void {\n    SendEmail::dispatch()->onQueue('Emails');\n    NonJob::dispatch()->onQueue('Ignored');\n    (new EventDispatch())->runShadowed();\n    (new EventDispatch())->runExplicit();\n  }\n}\n`,
      );
      // Queued listener in root app.
      await fs.writeFile(
        path.join(repo, 'app/Listeners/ShipNotification.php'),
        `<?php\nnamespace App\\Listeners;\nuse App\\Events\\OrderShipped;\nuse Illuminate\\Contracts\\Queue\\ShouldQueue;\nclass ShipNotification implements ShouldQueue {\n  public function handle(OrderShipped $event): void {}\n}\n`,
      );

      // Nested admitted Laravel app sharing same connection, queue, and listener FQN.
      const billing = path.join(repo, 'apps/billing');
      await copyFixture(billing);
      await fs.rm(path.join(billing, 'plain-nested'), { recursive: true, force: true });

      initGitRepo(repo);
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
      commitAll(repo, 'multi-app fixture');

      await runFullAnalysis(repo, analyzeOptions, { onProgress: () => {} });

      const queueEdges = await readGraphEdges(repo, QUEUE_EDGE_QUERY);
      expect(queueEdges.some((e) => e.includes('NonJob'))).toBe(false);
      expect(queueEdges.some((e) => e.includes('laravel-queue:["","redis"]:Emails'))).toBe(true);
      expect(
        queueEdges.some((e) => e.includes('laravel-queue:["apps/billing","redis"]:Emails')),
      ).toBe(true);

      const eventEdges = await readGraphEdges(repo, EVENT_EDGE_QUERY);
      const rootEventDispatches = eventEdges.filter((e) =>
        e.startsWith('PUBLISHES_TO:Method:app/EventDispatch.php:'),
      );
      expect(rootEventDispatches).toHaveLength(1);
      expect(rootEventDispatches[0]).toContain('EventDispatch.runExplicit#');
      expect(eventEdges.some((e) => e.includes('IgnoredListener'))).toBe(false);
      expect(
        eventEdges.some(
          (e) =>
            e.includes('Method:app/Listeners/ShipNotification.php:ShipNotification.handle#') &&
            e.includes('laravel-event:.::app.events.ordershipped'),
        ),
      ).toBe(true);
      expect(
        eventEdges.some(
          (e) =>
            e.includes(
              'Method:apps/billing/app/Listeners/ShipNotification.php:ShipNotification.handle#',
            ) && e.includes('laravel-event:apps/billing::app.events.ordershipped'),
        ),
      ).toBe(true);
    } finally {
      await closeLbug();
      vi.unstubAllEnvs();
      await temp.cleanup();
    }
  }, 180_000);

  it('materializes inherited handle() consumer edges for job subclasses without override', async () => {
    const temp = await createTempDir('gitnexus-test-laravel-inherited-job-');
    try {
      const root = await fs.realpath(temp.dbPath);
      vi.stubEnv('GITNEXUS_HOME', path.join(root, 'home'));
      vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
      vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
      vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
      vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');

      const repo = path.join(root, 'repo');
      await copyFixture(repo);
      await fs.writeFile(
        path.join(repo, 'app/Jobs/BaseJob.php'),
        `<?php\nnamespace App\\Jobs;\nuse Illuminate\\Bus\\Queueable;\nuse Illuminate\\Contracts\\Queue\\ShouldQueue;\nuse Illuminate\\Foundation\\Bus\\Dispatchable;\nclass BaseJob implements ShouldQueue {\n  use Dispatchable;\n  use Queueable;\n  public function handle(): void {}\n}\n`,
      );
      await fs.writeFile(
        path.join(repo, 'app/Jobs/ChildJob.php'),
        `<?php\nnamespace App\\Jobs;\nclass ChildJob extends BaseJob {}\n`,
      );
      await fs.writeFile(
        path.join(repo, 'app/Jobs/OverrideJob.php'),
        `<?php\nnamespace App\\Jobs;\nclass OverrideJob extends BaseJob {\n  public function handle(): void {}\n}\n`,
      );
      await fs.writeFile(
        path.join(repo, 'app/InheritedDispatch.php'),
        `<?php\nnamespace App;\nuse App\\Jobs\\ChildJob;\nuse App\\Jobs\\OverrideJob;\nclass InheritedDispatch {\n  public function run(): void {\n    ChildJob::dispatch()->onQueue('Emails');\n    OverrideJob::dispatch()->onQueue('Alerts');\n  }\n}\n`,
      );

      initGitRepo(repo);
      execFileSync('git', ['config', 'commit.gpgsign', 'false'], { cwd: repo });
      commitAll(repo, 'inherited job fixture');

      await runFullAnalysis(repo, analyzeOptions, { onProgress: () => {} });
      const edges = await readGraphEdges(repo, QUEUE_EDGE_QUERY);
      expect(
        edges.some((e) =>
          /^CONSUMES_FROM:Method:app\/Jobs\/BaseJob\.php:BaseJob\.handle#\d+:app\/Jobs\/BaseJob\.php:laravel-queue:\["","redis"\]:Emails:laravel-queue:handle:App\.Jobs\.ChildJob:redis:Emails$/.test(
            e,
          ),
        ),
      ).toBe(true);
      expect(
        edges.some((e) =>
          /^CONSUMES_FROM:Method:app\/Jobs\/OverrideJob\.php:OverrideJob\.handle#\d+:app\/Jobs\/OverrideJob\.php:laravel-queue:\["","redis"\]:Alerts:laravel-queue:handle:App\.Jobs\.OverrideJob:redis:Alerts$/.test(
            e,
          ),
        ),
      ).toBe(true);
    } finally {
      await closeLbug();
      vi.unstubAllEnvs();
      await temp.cleanup();
    }
  }, 120_000);
});
