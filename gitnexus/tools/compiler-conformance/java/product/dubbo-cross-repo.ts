import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { gitExecutable } from '../../../../../.github/scripts/git-executable.cjs';
import { forEachSequential } from '../../../../dist/lib/for-each-sequential.js';
import { compareCodeUnits } from '../../compare.mjs';
import { parseGroupConfig } from '../../../../dist/core/group/config-parser.js';
import { syncGroup } from '../../../../dist/core/group/sync.js';
import { closeLbug, executeParameterized } from '../../../../dist/core/lbug/pool-adapter.js';
import { DUBBO_SYMBOL_QUERY } from '../../../../dist/core/group/extractors/dubbo-extractor.js';
import {
  closeAllCachedBridges,
  closeBridgeDb,
  queryBridge,
} from '../../../../dist/core/group/bridge-db.js';
import {
  ensureBridgeReady,
  resolveBridgeNeighbors,
} from '../../../../dist/core/group/cross-impact.js';
import { LocalBackend } from '../../../../dist/mcp/local/local-backend.js';
import type {
  BridgeHandle,
  ContractRegistry,
  GroupImpactResult,
  StoredContract,
} from '../../../../src/core/group/types.js';

const CLI = fileURLToPath(new URL('../../../../dist/cli/index.js', import.meta.url));
const SOURCES = {
  api: `package api;
public interface Account {
  @SuppressWarnings("private") String get(Long id);
  <T> String get(T id, String tenant);
}`,
  provider: `package impl;
import api.Account;
import org.apache.dubbo.config.annotation.DubboService;
@DubboService(interfaceClass = Account.class, group = "accounts", version = "1")
public class AccountService implements Account {
  @SuppressWarnings("private") public String get(Long id) { return "account"; }
  public <T> String get(T id, String tenant) { return tenant; }
}`,
  consumer: `package app;
import api.Account;
import org.apache.dubbo.config.annotation.DubboReference;
public class Facade {
  @DubboReference(group = "accounts", version = "1") private Account account;
  public String load(Long id) {
    String result = account.get(id);
    Account account = null;
    account = null;
    return result;
  }
  public String reload(Long id) { return account.get(/* caller note */ id); }
}`,
};
// Persisted graph coordinates are zero-based, including declaration annotations.
const EXPECTED_START_LINES: Record<string, Record<string, number>> = {
  api: { Account: 1, get: 2 },
  provider: { AccountService: 3, get: 5 },
  consumer: { load: 5, reload: 11 },
};

const REPO_FILES: Record<string, string> = {
  api: 'Account',
  provider: 'AccountService',
  consumer: 'Facade',
};

async function createRepositories(root: string, env: NodeJS.ProcessEnv): Promise<void> {
  await forEachSequential(Object.entries(SOURCES), async ([repo, source]) => {
    const cwd = path.join(root, repo);
    await fs.mkdir(cwd);
    await fs.writeFile(path.join(cwd, `${REPO_FILES[repo]}.java`), source);
    execFileSync(gitExecutable, ['init', '-q'], { cwd });
    execFileSync(gitExecutable, ['add', '.'], { cwd });
    execFileSync(
      gitExecutable,
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        'commit',
        '-qm',
        'fixture',
      ],
      { cwd },
    );
    execFileSync(
      process.execPath,
      [CLI, 'analyze', '--name', `dubbo-${repo}`, '--index-only', '--skip-fts', '--skip-skills'],
      {
        cwd,
        env,
        timeout: 60_000,
        stdio: 'pipe',
        maxBuffer: 4 * 1024 * 1024,
      },
    );
  });
}

async function verifySymbolCoordinates(contracts: StoredContract[]): Promise<void> {
  await forEachSequential(contracts, async (contract) => {
    const poolId = `dubbo-${contract.repo}`;
    const [symbol] = await executeParameterized(
      poolId,
      'MATCH (n) WHERE n.id = $uid RETURN label(n) AS label, n.startLine AS line',
      { uid: contract.symbolUid },
    );
    assert.ok(['Method', 'Function', 'Class', 'Interface'].includes(symbol.label));
    assert.equal(Number(symbol.line), EXPECTED_START_LINES[contract.repo][contract.symbolRef.name]);
    const params = { ...contract.symbolRef, line: Number(symbol.line) };
    assert.deepEqual(await executeParameterized(poolId, DUBBO_SYMBOL_QUERY, params), [
      { uid: contract.symbolUid },
    ]);
    assert.deepEqual(
      await executeParameterized(poolId, DUBBO_SYMBOL_QUERY, { ...params, line: -1 }),
      [],
    );
  });
}

async function verifyBridgeNeighbors(
  handle: BridgeHandle,
  methods: StoredContract[],
  callers: StoredContract[],
): Promise<void> {
  const callerUids = callers.map((c) => c.symbolUid).sort(compareCodeUnits);
  const persisted = await queryBridge<{ uid: string }>(
    handle,
    'MATCH (c:Contract) WHERE c.repo = $repo AND c.contractId = $id RETURN c.symbolUid AS uid',
    { repo: 'consumer', id: callers[0].contractId },
  );
  assert.deepEqual(persisted.map((c) => c.uid).sort(compareCodeUnits), callerUids);
  await forEachSequential(['api', 'provider'], async (repo) => {
    const target = methods.find((c) => c.repo === repo);
    assert.ok(target);
    const neighbors = await resolveBridgeNeighbors(handle, {
      localRepo: repo,
      uids: [target.symbolUid],
      direction: 'upstream',
    });
    assert.deepEqual(
      [
        ...new Set(
          neighbors.filter((n) => n.neighborRepo === 'consumer').map((n) => n.neighborUid),
        ),
      ].sort(compareCodeUnits),
      callerUids,
    );
  });
  await forEachSequential(callers, async (caller) => {
    const neighbors = await resolveBridgeNeighbors(handle, {
      localRepo: 'consumer',
      uids: [caller.symbolUid],
      direction: 'downstream',
    });
    assert.deepEqual([...new Set(neighbors.map((n) => n.neighborRepo))].sort(compareCodeUnits), [
      'api',
      'provider',
    ]);
  });
}

async function verifyMcpImpact(contracts: StoredContract[]): Promise<void> {
  const backend = new LocalBackend();
  try {
    assert.equal(await backend.init(), true);
    const targets = ['api', 'provider'].flatMap((repo) =>
      ['get', ''].map((method) => ({ repo, method })),
    );
    await forEachSequential(targets, async ({ repo, method }) => {
      const target = contracts.find((c) => c.repo === repo && c.meta.method === method);
      assert.ok(target, `missing ${repo} ${method || 'type'} anchor`);
      const result = (await backend.callTool('impact', {
        repo: `@dubbo-demo/${repo}`,
        target_uid: target.symbolUid,
        direction: 'upstream',
      })) as GroupImpactResult | { error: string };
      if ('error' in result) assert.fail(result.error);
      assert.equal(
        result.cross.filter(
          (c) =>
            c.repo_path === 'consumer' &&
            c.contract.type === 'dubbo' &&
            c.contract.id === target.contractId,
        ).length,
        2,
      );
    });
  } finally {
    await backend.dispose();
  }
}

function verifyCallerLinks(
  contracts: StoredContract[],
  links: import('../../../../src/core/group/types.js').CrossLink[],
) {
  const methods = contracts.filter((c) => c.meta.method === 'get');
  assert.equal(methods.length, 4, 'one interface method, one implementation, two real callers');
  assert.ok(methods.every((c) => c.symbolUid && !c.symbolUid.startsWith('source-scan::')));
  const callers = methods.filter((c) => c.repo === 'consumer');
  assert.deepEqual(callers.map((c) => c.symbolRef.name).sort(compareCodeUnits), ['load', 'reload']);
  const callerUids = callers.map((c) => c.symbolUid).sort(compareCodeUnits);
  assert.equal(new Set(callerUids).size, 2);
  assert.equal(new Set(methods.map((c) => c.contractId)).size, 1);
  const methodLinks = links.filter((l) => l.contractId === callers[0].contractId);
  assert.equal(methodLinks.length, 4);
  for (const target of methods.filter((c) => c.role === 'provider')) {
    assert.deepEqual(
      methodLinks
        .filter((l) => l.to.symbolUid === target.symbolUid)
        .map((l) => l.from.symbolUid)
        .sort(compareCodeUnits),
      callerUids,
    );
  }
  return { methods, callers, callerUids };
}

test(
  'Dubbo: index three Git repos, sync real contracts, traverse the persisted bridge',
  { timeout: 180_000 },
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gitnexus-dubbo-'));
    const previousHome = process.env.GITNEXUS_HOME;
    process.env.GITNEXUS_HOME = path.join(root, 'home');
    const env = { ...process.env, GITNEXUS_SHARED_STORE: 'off', GITNEXUS_MEMORY: 'off' };
    try {
      await createRepositories(root, env);
      const groupDir = path.join(root, 'home', 'groups', 'dubbo-demo');
      await fs.mkdir(groupDir, { recursive: true });
      const yaml = `version: 1
name: dubbo-demo
repos:
  api: dubbo-api
  provider: dubbo-provider
  consumer: dubbo-consumer
detect:
  http: false
  grpc: false
  thrift: false
  topics: false
  dubbo: true
`;
      await fs.writeFile(path.join(groupDir, 'group.yaml'), yaml);
      const config = parseGroupConfig(yaml);
      const synced = await syncGroup(config, { groupDir });
      assert.deepEqual(synced.missingRepos, []);
      assert.deepEqual(synced.unreadableRepos, []);
      const { methods, callers, callerUids } = verifyCallerLinks(
        synced.contracts,
        synced.crossLinks,
      );
      const stored = JSON.parse(
        await fs.readFile(path.join(groupDir, 'contracts.json'), 'utf8'),
      ) as ContractRegistry;
      assert.deepEqual(
        stored.contracts
          .filter((c) => c.repo === 'consumer' && c.contractId === callers[0].contractId)
          .map((c) => c.symbolUid)
          .sort(compareCodeUnits),
        callerUids,
      );
      await verifySymbolCoordinates(synced.contracts);
      const bridge = await ensureBridgeReady(groupDir);
      if ('error' in bridge) assert.fail(bridge.error);
      try {
        await verifyBridgeNeighbors(bridge.handle, methods, callers);
        await verifyMcpImpact(synced.contracts);
      } finally {
        await closeBridgeDb(bridge.handle);
      }
      config.detect.dubbo = false;
      const disabled = await syncGroup(config, { skipWrite: true });
      assert.equal(disabled.contracts.length, 0);
    } finally {
      await closeLbug();
      await closeAllCachedBridges();
      if (previousHome === undefined) delete process.env.GITNEXUS_HOME;
      else process.env.GITNEXUS_HOME = previousHome;
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
