/**
 * Laravel queue group contracts via normal syncGroup ingress (graph-backed extractor).
 * Fixture owner: `test/fixtures/laravel-queue-mini` (copied per member per test).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';
import { runFullAnalysis } from '../../../src/core/run-analyze.js';
import { parseGroupConfig } from '../../../src/core/group/config-parser.js';
import { syncGroup } from '../../../src/core/group/sync.js';
import { laravelQueueContractId } from '../../../src/core/group/laravel-queue-contract.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import { closeLbug } from '../../../src/core/lbug/lbug-adapter.js';
import { getStoragePaths } from '../../../src/storage/repo-manager.js';
import { commitAll, initGitRepo } from '../../helpers/temp-git-repo.js';
import { createTempDir } from '../../helpers/test-db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_SRC = path.resolve(__dirname, '../../fixtures/laravel-queue-mini');
const phpAvailable = isLanguageAvailable(SupportedLanguages.PHP);

const GROUP_YAML_BASE = `
version: 1
name: laravel-queue-group
description: integration
repos:
  apps/producer: producer-index
  apps/consumer: consumer-index
links: []
packages: {}
detect:
  http: false
  grpc: false
  thrift: false
  topics: false
  laravel_queues: true
`;

const analyzeOptions = { skipAgentsMd: true, skipSkills: true, skipFts: true };

function writeGroup(home: string, laravelQueuesYaml: string): void {
  fs.mkdirSync(path.join(home, 'groups', 'laravel-queue'), { recursive: true });
  fs.writeFileSync(
    path.join(home, 'groups', 'laravel-queue', 'group.yaml'),
    GROUP_YAML_BASE + laravelQueuesYaml,
  );
}

function copyFixture(target: string): void {
  fs.cpSync(FIXTURE_SRC, target, { recursive: true });
}

function syncOptionsFor(home: string) {
  return {
    skipWrite: true,
    resolveRepoHandle: async (registryName: string, memberPath: string) => ({
      id: registryName,
      path: memberPath,
      repoPath: path.join(home, ...memberPath.split('/')),
      storagePath: path.join(home, ...memberPath.split('/'), '.gitnexus'),
    }),
  };
}

describe.skipIf(!phpAvailable)('laravel_queues group sync (graph ingress)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    await closeLbug();
    vi.unstubAllEnvs();
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function setupMembers(
    mutate?: (paths: { producerPath: string; consumerPath: string }) => void,
  ): Promise<string> {
    const temp = await createTempDir('gitnexus-test-laravel-group-sync-');
    cleanups.push(temp.cleanup);
    const home = await fs.promises.realpath(temp.dbPath);
    vi.stubEnv('GITNEXUS_HOME', path.join(home, 'home'));
    vi.stubEnv('GITNEXUS_STORAGE_PATH', undefined);
    vi.stubEnv('GITNEXUS_STORAGE_ROOT', undefined);
    vi.stubEnv('GITNEXUS_SHARED_STORE', 'off');
    vi.stubEnv('GITNEXUS_LBUG_EXTENSION_INSTALL', 'load-only');

    const producerPath = path.join(home, 'apps', 'producer');
    const consumerPath = path.join(home, 'apps', 'consumer');
    copyFixture(producerPath);
    copyFixture(consumerPath);
    mutate?.({ producerPath, consumerPath });
    for (const repoPath of [producerPath, consumerPath]) {
      initGitRepo(repoPath);
      commitAll(repoPath, 'init');
      await runFullAnalysis(repoPath, analyzeOptions, { onProgress: () => {} });
      expect(getStoragePaths(repoPath).lbugPath).toBeTruthy();
    }
    return home;
  }

  it('links producer and consumer members on mapped physical broker + exact queue case', async () => {
    const home = await setupMembers();
    writeGroup(
      home,
      `
laravel_queues:
  apps/producer:
    "":
      redis: east-broker
  apps/consumer:
    "":
      redis: east-broker
`,
    );
    const config = parseGroupConfig(
      fs.readFileSync(path.join(home, 'groups', 'laravel-queue', 'group.yaml'), 'utf-8'),
    );
    const result = await syncGroup(config, syncOptionsFor(home));
    const expectedId = laravelQueueContractId('east-broker', 'Emails');
    const queueLinks = result.crossLinks.filter((l) => l.type === 'laravel_queue');
    expect(queueLinks.length).toBeGreaterThanOrEqual(1);
    expect(queueLinks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          contractId: expectedId,
          matchType: 'exact',
          type: 'laravel_queue',
          from: expect.objectContaining({ repo: 'apps/consumer' }),
          to: expect.objectContaining({ repo: 'apps/producer' }),
        }),
      ]),
    );
    expect(queueLinks.every((l) => l.from.repo !== l.to.repo)).toBe(true);
    expect(
      queueLinks.some(
        (l) =>
          l.from.symbolUid !== '' &&
          l.to.symbolUid !== '' &&
          !l.from.symbolUid.startsWith('File:') &&
          !l.to.symbolUid.startsWith('File:'),
      ),
    ).toBe(true);
  }, 180_000);

  it('does not cross-link when queue case differs between members', async () => {
    const home = await setupMembers(({ consumerPath }) => {
      const dispatchPath = path.join(consumerPath, 'app/Dispatch.php');
      fs.writeFileSync(
        dispatchPath,
        fs.readFileSync(dispatchPath, 'utf8').replace("onQueue('Emails')", "onQueue('emails')"),
      );
    });
    writeGroup(
      home,
      `
laravel_queues:
  apps/producer:
    "":
      redis: east-broker
  apps/consumer:
    "":
      redis: east-broker
`,
    );
    const config = parseGroupConfig(
      fs.readFileSync(path.join(home, 'groups', 'laravel-queue', 'group.yaml'), 'utf-8'),
    );
    const result = await syncGroup(config, syncOptionsFor(home));
    const expectedUpper = laravelQueueContractId('east-broker', 'Emails');
    const expectedLower = laravelQueueContractId('east-broker', 'emails');
    const links = result.crossLinks.filter((l) => l.type === 'laravel_queue');
    expect(links).toEqual([]);
    const ids = new Set(result.contracts.map((c) => c.contractId));
    expect(ids.has(expectedUpper) && ids.has(expectedLower)).toBe(true);
  }, 180_000);

  it('does not link when physical broker mapping differs despite identical queue spelling', async () => {
    const home = await setupMembers();
    writeGroup(
      home,
      `
laravel_queues:
  apps/producer:
    "":
      redis: east-broker
  apps/consumer:
    "":
      redis: west-broker
`,
    );
    const config = parseGroupConfig(
      fs.readFileSync(path.join(home, 'groups', 'laravel-queue', 'group.yaml'), 'utf-8'),
    );
    const result = await syncGroup(config, syncOptionsFor(home));
    const links = result.crossLinks.filter((l) => l.type === 'laravel_queue');
    expect(links).toEqual([]);
    const ids = new Set(result.contracts.map((c) => c.contractId));
    expect(ids.has(laravelQueueContractId('east-broker', 'Emails'))).toBe(true);
    expect(ids.has(laravelQueueContractId('west-broker', 'Emails'))).toBe(true);
  }, 180_000);

  it('emits no laravel_queue contracts when mapping is absent (no-mapping negative)', async () => {
    const home = await setupMembers();
    writeGroup(home, '');
    const config = parseGroupConfig(
      fs.readFileSync(path.join(home, 'groups', 'laravel-queue', 'group.yaml'), 'utf-8'),
    );
    const result = await syncGroup(config, syncOptionsFor(home));
    expect(result.missingRepos).toEqual([]);
    expect(result.unreadableRepos).toEqual([]);
    expect(result.failedRepos).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(Object.keys(result.repoSnapshots).sort()).toEqual(['apps/consumer', 'apps/producer']);
    expect(result.contracts.filter((c) => c.type === 'laravel_queue')).toEqual([]);
    expect(result.crossLinks.filter((l) => l.type === 'laravel_queue')).toEqual([]);
  }, 180_000);

  it('does not leak root broker mapping to an unmapped nested admitted app', async () => {
    const home = await setupMembers(({ producerPath }) => {
      const nested = path.join(producerPath, 'packages/billing');
      copyFixture(nested);
      fs.rmSync(path.join(nested, 'plain-nested'), { recursive: true, force: true });
      fs.writeFileSync(
        path.join(nested, 'app/Jobs/SendEmail.php'),
        `<?php\nnamespace App\\Jobs;\nuse Illuminate\\Contracts\\Queue\\ShouldQueue;\nclass SendEmail implements ShouldQueue {\n  public function handle(): void {}\n}\n`,
      );
      fs.writeFileSync(
        path.join(nested, 'app/Dispatch.php'),
        `<?php\nnamespace App;\nuse App\\Jobs\\SendEmail;\nclass Dispatch {\n  public function run(): void {\n    SendEmail::dispatch()->onQueue('BillingEmails');\n  }\n}\n`,
      );
    });
    writeGroup(
      home,
      `
laravel_queues:
  apps/producer:
    "":
      redis: east-broker
  apps/consumer:
    "":
      redis: east-broker
`,
    );
    const config = parseGroupConfig(
      fs.readFileSync(path.join(home, 'groups', 'laravel-queue', 'group.yaml'), 'utf-8'),
    );
    const result = await syncGroup(config, syncOptionsFor(home));
    const queueContracts = result.contracts.filter((c) => c.type === 'laravel_queue');
    expect(queueContracts.some((c) => c.meta.laravelAppRoot === 'packages/billing')).toBe(false);
    expect(queueContracts.some((c) => c.meta.queueName === 'BillingEmails')).toBe(false);
    expect(
      result.crossLinks.some(
        (l) => l.type === 'laravel_queue' && l.contractId.includes('BillingEmails'),
      ),
    ).toBe(false);
    expect(
      result.crossLinks.some(
        (l) =>
          l.type === 'laravel_queue' &&
          l.contractId === laravelQueueContractId('east-broker', 'Emails'),
      ),
    ).toBe(true);
  }, 180_000);
});
