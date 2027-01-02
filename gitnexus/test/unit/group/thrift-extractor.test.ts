import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import fsp from 'node:fs/promises';
import * as path from 'node:path';
import * as os from 'node:os';
import { _captureLogger } from '../../../src/core/logger.js';

import {
  ThriftExtractor,
  buildThriftContext,
  thriftMethodContractId,
  thriftServiceContractId,
} from '../../../src/core/group/extractors/thrift-extractor.js';
import { serviceFromAnnotatedClient } from '../../../src/core/group/extractors/thrift-patterns/java.js';
import type { RepoHandle } from '../../../src/core/group/types.js';

describe('ThriftExtractor', () => {
  let tmpDir: string;
  let extractor: ThriftExtractor;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gitnexus-thrift-'));
    extractor = new ThriftExtractor();
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  function writeFile(relPath: string, content: string): void {
    const full = path.join(tmpDir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }

  const makeRepo = (repoPath: string): RepoHandle => ({
    id: 'test-repo',
    path: 'test/app',
    repoPath,
    storagePath: path.join(repoPath, '.gitnexus'),
  });

  // #4851: glob does not walk `**` into a link, so a repository registered
  // through a Windows junction (or a symlinked root) must still be scanned.
  it('finds the same contracts through a linked repository root', async () => {
    writeFile(
      'idl/order.thrift',
      'namespace java billing.v1\n\nservice OrderService {\n  PlaceOrderResponse PlaceOrder(1: PlaceOrderRequest request)\n}',
    );
    const linked = `${tmpDir}-link`;
    fs.symlinkSync(tmpDir, linked, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const direct = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      const viaLink = await extractor.extract(null, linked, makeRepo(linked));
      expect(direct.length).toBeGreaterThan(0);
      expect(viaLink.map((c) => c.contractId).sort()).toEqual(
        direct.map((c) => c.contractId).sort(),
      );
    } finally {
      fs.rmSync(linked, { force: true });
    }
  });

  it('test_extract_thrift_single_method_returns_idl_provider', async () => {
    writeFile(
      'idl/order.thrift',
      `namespace java billing.v1

service OrderService {
  PlaceOrderResponse PlaceOrder(1: PlaceOrderRequest request)
}`,
    );

    const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));

    expect(contracts).toHaveLength(1);
    expect(contracts[0]).toMatchObject({
      contractId: 'thrift::billing.v1.OrderService/PlaceOrder',
      type: 'thrift',
      role: 'provider',
      symbolName: 'OrderService.PlaceOrder',
      confidence: 0.85,
      meta: {
        namespace: 'billing.v1',
        service: 'OrderService',
        method: 'PlaceOrder',
        source: 'thrift_idl',
      },
    });
    expect(contracts[0].symbolRef).toEqual({
      filePath: 'idl/order.thrift',
      name: 'OrderService.PlaceOrder',
    });
  });

  it('test_extract_thrift_multiple_services_and_methods_returns_all', async () => {
    writeFile(
      'contracts/orders.thrift',
      `namespace java billing.v1

service OrderService {
  PlaceOrderResponse PlaceOrder(1: PlaceOrderRequest request)
  OrderStatus GetOrderStatus(1: string orderId)
}

service InvoiceService {
  Invoice CreateInvoice(1: string orderId)
}`,
    );

    const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));

    expect(contracts.map((c) => c.contractId).sort()).toEqual([
      'thrift::billing.v1.InvoiceService/CreateInvoice',
      'thrift::billing.v1.OrderService/GetOrderStatus',
      'thrift::billing.v1.OrderService/PlaceOrder',
    ]);
  });

  it('test_extract_thrift_prefers_java_namespace_over_other_namespaces', async () => {
    writeFile(
      'order.thrift',
      `namespace py billing_python.v1
namespace java billing.v1
namespace go billinggo

service OrderService {
  PlaceOrderResponse PlaceOrder(1: PlaceOrderRequest request)
}`,
    );

    const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));

    expect(contracts[0].contractId).toBe('thrift::billing.v1.OrderService/PlaceOrder');
    expect(contracts[0].meta.namespace).toBe('billing.v1');
  });

  it('test_extract_thrift_uses_first_non_java_namespace_when_java_missing', async () => {
    writeFile(
      'order.thrift',
      `namespace py billing_python.v1
namespace go billinggo

service OrderService {
  PlaceOrderResponse PlaceOrder(1: PlaceOrderRequest request)
}`,
    );

    const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));

    expect(contracts[0].contractId).toBe('thrift::billing_python.v1.OrderService/PlaceOrder');
    expect(contracts[0].meta.namespace).toBe('billing_python.v1');
  });

  it('test_extract_thrift_without_namespace_uses_service_only', async () => {
    writeFile(
      'order.thrift',
      `service OrderService {
  PlaceOrderResponse PlaceOrder(1: PlaceOrderRequest request)
}`,
    );

    const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));

    expect(contracts[0].contractId).toBe('thrift::OrderService/PlaceOrder');
    expect(contracts[0].meta.namespace).toBe('');
  });

  it('test_extract_thrift_ignores_braces_inside_comments_and_strings', async () => {
    writeFile(
      'idl/tricky.thrift',
      `namespace java billing.v1

service OrderService {
  // A comment with } should not close the service.
  /* A block comment with { and } should not affect depth. */
  PlaceOrderResponse PlaceOrder(1: PlaceOrderRequest request)
  const string NOTE = "literal with } and { braces"
  OrderStatus GetOrderStatus(1: string orderId)
}`,
    );

    const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));

    expect(contracts.map((c) => c.symbolName).sort()).toEqual([
      'OrderService.GetOrderStatus',
      'OrderService.PlaceOrder',
    ]);
  });

  it('includes the methods a service inherits', async () => {
    writeFile(
      'idl/shared/core.thrift',
      'namespace java demo.core\nservice Core extends Missing { void reset() }',
    );
    writeFile(
      'idl/base.thrift',
      'namespace java demo.base\ninclude "shared/core.thrift"\nservice Base extends core.Core { string ping() }',
    );
    writeFile('old/base.thrift', 'namespace java demo.old\nservice Base { void removed() }');
    writeFile('idl/core.thrift', 'namespace java demo.old\nservice Core { void removed() }');
    writeFile(
      'idl/user.thrift',
      `namespace java demo.user
include "base.thrift"
service UserService extends base.Base { string getUser(1: i64 id) }
service AdminService
  extends UserService { void ban(1: i64 id) }
service LoopA extends LoopB { void a() }
service LoopB extends LoopA { void b() }`,
    );
    const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
    const found = contracts
      .filter((c) => c.symbolRef.filePath === 'idl/user.thrift')
      .map((c) => c.contractId.replace('thrift::demo.', ''));

    expect(found).toEqual([
      'user.UserService/getUser',
      'user.UserService/ping',
      'user.UserService/reset',
      'user.AdminService/ban',
      'user.AdminService/getUser',
      'user.AdminService/ping',
      'user.AdminService/reset',
      'user.LoopA/a',
      'user.LoopA/b',
      'user.LoopB/b',
      'user.LoopB/a',
    ]);
  });

  it.each([
    ['found through a search folder', 'include "common/base.thrift"', ['own', 'ping']],
    ['found with ../ from a search folder', 'include "../common/base.thrift"', ['own', 'ping']],
    ['found with ./ in the path', 'include "./common/base.thrift"', ['own', 'ping']],
    [
      'in one of two included files',
      'include "no/base.thrift"\ninclude "common/base.thrift"',
      ['own', 'ping'],
    ],
    [
      'included after a comment',
      '/* x */ include /* "y" */ \'common/base.thrift\'',
      ['own', 'ping'],
    ],
    [
      'included once, and once in a comment',
      '/*\ninclude "other/base.thrift"\n*/\ninclude "common/base.thrift"',
      ['own', 'ping'],
    ],
    ['only included in a comment', '/*\ninclude "common/base.thrift"\n*/', ['own']],
    ['only included in a text', 'const string A = \'\ninclude "common/base.thrift"\'', ['own']],
    ['included from two possible folders', 'include "base.thrift"', ['own']],
    ['not in the repository', 'include "missing/base.thrift"', ['own']],
  ])('handles a base service that is %s', async (_, include, methods) => {
    writeFile('idl/common/base.thrift', 'service Base { string ping() }');
    writeFile('other/base.thrift', 'service Base { void removed() }');
    writeFile(
      'services/user.thrift',
      `${include}\nservice UserService extends base.Base { void own() }`,
    );

    const { servicesByName } = await buildThriftContext(tmpDir);

    expect(servicesByName.get('UserService')?.[0].methods).toEqual(methods);
  });

  it.each([
    `cpp_include "include 'x" include 'base.thrift'`,
    `cpp_include 'include "x' include /* comment */ "base.thrift"`,
  ])(
    'keeps a real include following a header containing a partial directive in %s',
    async (header) => {
      writeFile('base.thrift', 'service Base { void ping() }');
      writeFile('client.thrift', header + '\nservice Client extends base.Base { void own() }');
      const { servicesByName } = await buildThriftContext(tmpDir);
      expect(servicesByName.get('Client')?.[0].methods).toEqual(['own', 'ping']);
    },
  );

  it.each([true, false])(
    'respects whether differently cased paths identify the same file (%s)',
    async (same) => {
      writeFile('base.thrift', 'service Base { void ping() }');
      writeFile('other.thrift', 'service Other {}');
      writeFile(
        'client.thrift',
        'include "Base.thrift"\nservice Client extends Base.Base { void own() }',
      );
      const stat = fsp.lstat;
      const include = path.join(tmpDir, 'Base.thrift');
      const target = path.join(tmpDir, same ? 'base.thrift' : 'other.thrift');
      const lookup = vi.spyOn(fsp, 'lstat').mockImplementation((file, options) => {
        return stat(file === include ? target : file, options);
      });
      try {
        const { servicesByName } = await buildThriftContext(tmpDir);
        expect(servicesByName.get('Client')?.[0].methods).toEqual(same ? ['own', 'ping'] : ['own']);
      } finally {
        lookup.mockRestore();
      }
    },
  );

  it.each([
    ['vendor/Common/base.thrift', 'same', ['own']],
    ['vendor/common/Base.THRIFT', 'same', ['own']],
    ['vendor/Common/base.thrift', 'missing', ['own', 'ping']],
    ['legacy/Common/Base.thrift', 'same', ['own', 'ping']],
    ['legacy/Common/Base.thrift', 'missing', ['own']],
    ['legacy/Common/Base.thrift', 'different', ['own']],
    ['legacy/common/base.thrift', 'same', ['own', 'ping']],
  ] as const)(
    'checks the filesystem for a case variant of a search include at %s (%s file)',
    async function lookupCaseVariant(file, result, expected) {
      writeFile('.gitnexusignore', 'vendor/\n');
      if (file.startsWith('vendor/')) {
        writeFile('legacy/common/base.thrift', 'service Base { void ping() }');
      }
      writeFile(file, 'service Base { void ping() }');
      writeFile(
        'idl/client.thrift',
        'include "common/base.thrift"\nservice Client extends base.Base { void own() }',
      );

      const stat = fsp.lstat;
      const target = path.join(tmpDir, file);
      const include = path.join(tmpDir, file.split('/')[0], 'common/base.thrift');
      const resolved = {
        same: target,
        missing: path.join(tmpDir, 'missing.thrift'),
        different: path.join(tmpDir, 'idl/client.thrift'),
      }[result];
      const lookup = vi.spyOn(fsp, 'lstat').mockImplementation(function mockStat(request, options) {
        return stat(request === include ? resolved : request, options);
      });
      try {
        const { servicesByName } = await buildThriftContext(tmpDir);
        expect(servicesByName.get('Client')?.[0].methods).toEqual(expected);
        if (target === include) expect(lookup).not.toHaveBeenCalledWith(target, expect.anything());
      } finally {
        lookup.mockRestore();
      }
    },
  );

  it('does not replace an external include with an unrelated in-repo service', async () => {
    writeFile('base.thrift', 'service Base { void external() }');
    writeFile('repo/base.thrift', 'service Base { void wrong() }');
    writeFile(
      'repo/client.thrift',
      'include "../base.thrift"\nservice Client extends base.Base { void own() }',
    );
    const { servicesByName } = await buildThriftContext(path.join(tmpDir, 'repo'));
    expect(servicesByName.get('Client')?.[0].methods).toEqual(['own']);
  });

  it('does not infer a bare search include from the only indexed suffix', async () => {
    writeFile('vendor/base.thrift', 'service Base { void external() }');
    writeFile('legacy/base.thrift', 'service Base { void wrong() }');
    writeFile(
      'src/client.thrift',
      'include "base.thrift"\nservice Client extends base.Base { void own() }',
    );
    const { servicesByName } = await buildThriftContext(tmpDir);
    expect(servicesByName.get('Client')?.[0].methods).toEqual(['own']);
  });
  it.each(['vendor', 'ignored', '.shadow'])(
    'does not mistake a qualified search suffix for a unique include with %s shadowing it',
    async (folder) => {
      writeFile('.gitnexusignore', 'ignored/\n');
      writeFile(folder + '/generated/common/base.thrift', 'service Base { void external() }');
      writeFile('legacy/common/base.thrift', 'service Base { void wrong() }');
      writeFile(
        'idl/client.thrift',
        'include "common/base.thrift"\nservice Client extends base.Base { void own() }',
      );
      const { servicesByName } = await buildThriftContext(tmpDir);
      expect(servicesByName.get('Client')?.[0].methods).toEqual(['own']);
    },
  );

  it.each([
    ['complete walk', 1, ['own', 'ping']],
    ['entry limit', 20_000, ['own']],
    ['read error', 1, ['own']],
  ] as const)(
    'preserves relative includes and checks the search folder on a %s',
    async (reason, total, expected) => {
      writeFile('node_modules/ordinary.txt', '');
      writeFile('legacy/common/base.thrift', 'service Base { void ping() }');
      writeFile(
        'idl/client.thrift',
        'include "common/base.thrift"\nservice Client extends base.Base { void own() }',
      );
      writeFile(
        'idl/local.thrift',
        'include "../legacy/common/base.thrift"\nservice Local extends base.Base { void local() }',
      );
      const folder = path.join(tmpDir, 'node_modules');
      const [ordinary] = fs.readdirSync(folder, { withFileTypes: true });
      let visited = 0;
      let closed = false;
      async function* includeWalkEntries() {
        try {
          while (visited < total) {
            visited++;
            yield ordinary;
            if (reason === 'read error') throw new Error('directory read failed');
          }
        } finally {
          closed = true;
        }
      }
      const fakeDirectory: AsyncIterable<fs.Dirent> = {
        [Symbol.asyncIterator]: includeWalkEntries,
      };
      const log = _captureLogger();
      const original = fsp.opendir;
      const open = vi.spyOn(fsp, 'opendir').mockImplementation(async (dir, options) => {
        if (dir !== folder) return original(dir, options);
        return fakeDirectory as fs.Dir;
      });
      try {
        const { servicesByName } = await buildThriftContext(tmpDir);
        expect(servicesByName.get('Client')?.[0].methods).toEqual(expected);
        expect(servicesByName.get('Local')?.[0].methods).toEqual(['local', 'ping']);
        expect(visited).toBeGreaterThan(0);
        expect(visited).toBeLessThanOrEqual(10_000);
        expect(closed).toBe(true);
        const warnings = log
          .records()
          .filter((record) => record.msg.includes('Thrift') && record.limit === 10_000);
        expect(warnings).toHaveLength(reason === 'entry limit' ? 1 : 0);
      } finally {
        log.restore();
        open.mockRestore();
      }
    },
  );

  it('does not replace an ignored local include with an unrelated file', async () => {
    writeFile('.gitnexusignore', 'idl/common/base.thrift\n');
    writeFile('idl/common/base.thrift', 'service Base { void ping() }');
    writeFile('legacy/common/base.thrift', 'service Base { void obsolete() }');
    writeFile(
      'idl/client.thrift',
      'include "common/base.thrift"\nservice Client extends base.Base { void own() }',
    );
    const { servicesByName } = await buildThriftContext(tmpDir);
    expect(servicesByName.get('Client')?.[0].methods).toEqual(['own']);
  });

  it.skipIf(process.platform === 'win32')(
    'counts an ignored file symlink by its include path',
    async () => {
      writeFile('notes.md', 'docs');
      writeFile('idl/common/base.thrift', 'service Base { void ping() }');
      writeFile(
        'services/user.thrift',
        'include "common/base.thrift"\nservice UserService extends base.Base { void own() }',
      );
      const shadow = path.join(tmpDir, 'node_modules/common/base.thrift');
      await fsp.mkdir(path.dirname(shadow), { recursive: true });
      await fsp.symlink('../../notes.md', shadow, 'file');
      const { servicesByName } = await buildThriftContext(tmpDir);
      expect(servicesByName.get('UserService')?.[0].methods).toEqual(['own']);
    },
  );
  it.skipIf(process.platform === 'win32')(
    'preserves a unique include alongside direct and chained links to an unrelated file',
    async () => {
      writeFile('notes.md', 'docs');
      await fsp.symlink('notes.md', path.join(tmpDir, 'README.md'), 'file');
      await fsp.symlink('README.md', path.join(tmpDir, 'guide.md'), 'file');
      writeFile('idl/common/base.thrift', 'service Base { void ping() }');
      writeFile(
        'services/user.thrift',
        'include "common/base.thrift"\nservice UserService extends base.Base { void own() }',
      );
      const { servicesByName } = await buildThriftContext(tmpDir);
      expect(servicesByName.get('UserService')?.[0].methods).toEqual(['own', 'ping']);
    },
  );
  it.skipIf(process.platform === 'win32')(
    'preserves a unique include beside a dangling documentation link',
    async function danglingLink() {
      await fsp.symlink('missing.md', path.join(tmpDir, 'README.md'), 'file');
      writeFile('idl/common/base.thrift', 'service Base { void ping() }');
      writeFile(
        'services/user.thrift',
        'include "common/base.thrift"\nservice UserService extends base.Base { void own() }',
      );
      const { servicesByName } = await buildThriftContext(tmpDir);
      expect(servicesByName.get('UserService')?.[0].methods).toEqual(['own', 'ping']);
    },
  );
  it.skipIf(process.platform === 'win32')(
    'keeps a unique include beside a link to external documentation',
    async () => {
      writeFile('notes.md', 'docs');
      writeFile('repo/definitions/common/base.thrift', 'service Base { void ping() }');
      writeFile(
        'repo/idl/client.thrift',
        'include "common/base.thrift"\nservice Client extends base.Base { void own() }',
      );
      await fsp.symlink('../notes.md', path.join(tmpDir, 'repo/README.md'), 'file');
      const { servicesByName } = await buildThriftContext(path.join(tmpDir, 'repo'));
      expect(servicesByName.get('Client')?.[0].methods).toEqual(['own', 'ping']);
    },
  );
  it.skipIf(process.platform === 'win32')(
    'declines search inference when a symlinked include directory may shadow it',
    async () => {
      writeFile('external/common/base.thrift', 'service Base { void ping() }');
      writeFile('repo/legacy/common/base.thrift', 'service Base { void obsolete() }');
      writeFile(
        'repo/idl/client.thrift',
        'include "common/base.thrift"\nservice Client extends base.Base { void own() }',
      );
      await fsp.symlink('../external', path.join(tmpDir, 'repo/vendor'), 'dir');
      const { servicesByName } = await buildThriftContext(path.join(tmpDir, 'repo'));
      expect(servicesByName.get('Client')?.[0].methods).toEqual(['own']);
    },
  );

  it('test_extract_thrift_malformed_unclosed_service_is_skipped', async () => {
    writeFile(
      'idl/broken.thrift',
      `namespace java billing.v1

service OrderService {
  PlaceOrderResponse PlaceOrder(1: PlaceOrderRequest request)
`,
    );

    await expect(extractor.extract(null, tmpDir, makeRepo(tmpDir))).resolves.toEqual([]);
  });

  it('test_extract_repo_without_thrift_returns_empty', async () => {
    writeFile('src/index.ts', 'console.log("hello")');

    const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));

    expect(contracts).toEqual([]);
  });

  // ─── #1156-followup: thrift extractor must honour .gitnexusignore ────
  //
  // Both the `.thrift` IDL glob (in `buildThriftContext`) and the
  // source-scan glob (in `extract`) used a hardcoded ignore array that
  // bypassed `IgnoreService`. Both globs now consume the shared filter
  // so any `.gitnexusignore` pattern is honoured.
  describe('respects .gitnexusignore (#1156-followup)', () => {
    it('thrift IDL glob skips files matched by .gitnexusignore', async () => {
      writeFile(
        'idl/order.thrift',
        `namespace java billing.v1

service OrderService {
  PlaceOrderResponse PlaceOrder(1: PlaceOrderRequest request)
}`,
      );
      writeFile(
        'mentor_env/lib/leaked.thrift',
        `namespace java leaked.v1

service LeakedService {
  LeakedResponse Ping(1: LeakedRequest request)
}`,
      );
      writeFile('.gitnexusignore', 'mentor_env/\n');

      const contracts = await extractor.extract(null, tmpDir, makeRepo(tmpDir));
      expect(
        contracts.find((c) => c.contractId === 'thrift::billing.v1.OrderService/PlaceOrder'),
      ).toBeDefined();
      expect(contracts.some((c) => c.symbolRef?.filePath?.startsWith('mentor_env/'))).toBe(false);
      expect(
        contracts.find((c) => c.contractId === 'thrift::leaked.v1.LeakedService/Ping'),
      ).toBeUndefined();
    });
  });

  // --- Annotation-based thrift client detection (#2629) ---
  // Note: End-to-end Java consumer tests are in conformance tests
  // (java-fixture-ownership guard blocks Java parsing in unit tests).
  // These tests verify the service name extraction logic.
  describe('annotation-based thrift client service name extraction (#2629)', () => {
    it('extracts service from ISimpleServiceClient pattern with ThriftClient annotation', () => {
      const result = serviceFromAnnotatedClient('ISimpleServiceClient', 'SimpleThriftClient');
      expect(result).toEqual({
        serviceName: 'SimpleService',
        usesGeneratedServiceMember: true,
      });
    });

    it('extracts service from ServiceClient pattern with a Thrift-qualified RpcClient annotation', () => {
      const result = serviceFromAnnotatedClient(
        'OrderServiceClient',
        'com.example.thrift.OrderRpcClient',
      );
      expect(result).toEqual({
        serviceName: 'OrderService',
        usesGeneratedServiceMember: true,
      });
    });

    it('rejects an unqualified RpcClient alias', () => {
      expect(serviceFromAnnotatedClient('OrderServiceClient', 'OrderRpcClient')).toBeNull();
    });

    it('extracts service from IClient pattern', () => {
      const result = serviceFromAnnotatedClient('IUserClient', 'UserThriftClient');
      expect(result).toEqual({
        serviceName: 'User',
        usesGeneratedServiceMember: true,
      });
    });

    it('handles qualified type names', () => {
      const result = serviceFromAnnotatedClient(
        'com.example.service.IOrderServiceClient',
        'OrderThriftClient',
      );
      expect(result).toEqual({
        serviceName: 'OrderService',
        usesGeneratedServiceMember: true,
      });
    });

    it('returns null for non-thrift annotations', () => {
      const result = serviceFromAnnotatedClient('SomeService', 'Autowired');
      expect(result).toBeNull();
    });

    it('returns null for negating annotations (@NotThriftClient)', () => {
      const result = serviceFromAnnotatedClient('OrderClient', 'NotThriftClient');
      expect(result).toBeNull();
    });

    it('returns null for negating annotations (@NonThriftClient)', () => {
      const result = serviceFromAnnotatedClient('OrderClient', 'NonThriftClient');
      expect(result).toBeNull();
    });

    it.each(['DisabledThriftClient', 'SkippedThriftClient', 'IgnoredThriftClient'])(
      'returns null for the negating annotation %s',
      (annotation) => {
        expect(serviceFromAnnotatedClient('OrderClient', annotation)).toBeNull();
      },
    );

    it.each(['NotificationThriftClient', 'NonprofitThriftClient'])(
      'extracts a service for the positive annotation %s',
      (annotation) => {
        expect(serviceFromAnnotatedClient('OrderClient', annotation)).toEqual({
          serviceName: 'Order',
          usesGeneratedServiceMember: true,
        });
      },
    );

    it('returns null for non-Client type patterns', () => {
      const result = serviceFromAnnotatedClient('OrderService', 'OrderThriftClient');
      expect(result).toBeNull();
    });

    it('handles ServiceServiceClient pattern correctly', () => {
      const result = serviceFromAnnotatedClient('UserServiceServiceClient', 'UserThriftClient');
      expect(result).toEqual({
        serviceName: 'UserServiceService',
        usesGeneratedServiceMember: true,
      });
    });

    it('handles qualified annotation names', () => {
      const result = serviceFromAnnotatedClient(
        'IUserClient',
        'com.example.annotations.UserThriftClient',
      );
      expect(result).toEqual({
        serviceName: 'User',
        usesGeneratedServiceMember: true,
      });
    });

    it('handles single-character service names', () => {
      const result = serviceFromAnnotatedClient('IAClient', 'AThriftClient');
      expect(result).toEqual({
        serviceName: 'A',
        usesGeneratedServiceMember: true,
      });
    });
  });
});

describe('buildThriftContext', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'gitnexus-thrift-context-'));
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  it('test_buildThriftContext_parses_namespace_service_methods_and_path', async () => {
    await fsp.mkdir(path.join(tmpDir, 'idl'), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, 'idl', 'order.thrift'),
      `namespace java billing.v1

service OrderService {
  PlaceOrderResponse PlaceOrder(1: PlaceOrderRequest request)
  OrderStatus GetOrderStatus(1: string orderId)
}`,
    );

    const context = await buildThriftContext(tmpDir);

    expect(context.namespacesByThrift.get('idl/order.thrift')).toBe('billing.v1');
    expect(context.servicesByName.get('OrderService')).toEqual([
      {
        namespace: 'billing.v1',
        serviceName: 'OrderService',
        methods: ['PlaceOrder', 'GetOrderStatus'],
        thriftPath: 'idl/order.thrift',
      },
    ]);
  });

  it('test_buildThriftContext_without_files_returns_empty_maps', async () => {
    const context = await buildThriftContext(tmpDir);

    expect(context.namespacesByThrift.size).toBe(0);
    expect(context.servicesByName.size).toBe(0);
  });

  it('skips .thrift files under .gitnexusignore paths (#1156-followup)', async () => {
    await fsp.mkdir(path.join(tmpDir, 'idl'), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, 'idl', 'order.thrift'),
      `namespace java billing.v1

service OrderService {
  PlaceOrderResponse PlaceOrder(1: PlaceOrderRequest request)
}`,
    );
    await fsp.mkdir(path.join(tmpDir, 'third_party'), { recursive: true });
    await fsp.writeFile(
      path.join(tmpDir, 'third_party', 'leaked.thrift'),
      `namespace java leaked.v1

service LeakedService {
  LeakedResponse Ping(1: LeakedRequest request)
}`,
    );
    await fsp.writeFile(path.join(tmpDir, '.gitnexusignore'), 'third_party/\n');

    const context = await buildThriftContext(tmpDir);
    expect(context.servicesByName.has('OrderService')).toBe(true);
    expect(context.servicesByName.has('LeakedService')).toBe(false);
  });
});

describe('Thrift contract id helpers', () => {
  it('test_thriftMethodContractId_with_namespace', () => {
    expect(thriftMethodContractId('billing.v1', 'OrderService', 'PlaceOrder')).toBe(
      'thrift::billing.v1.OrderService/PlaceOrder',
    );
  });

  it('test_thriftMethodContractId_without_namespace', () => {
    expect(thriftMethodContractId('', 'OrderService', 'PlaceOrder')).toBe(
      'thrift::OrderService/PlaceOrder',
    );
  });

  it('test_thriftServiceContractId_with_namespace', () => {
    expect(thriftServiceContractId('billing.v1', 'OrderService')).toBe(
      'thrift::billing.v1.OrderService/*',
    );
  });

  it('test_thriftServiceContractId_without_namespace', () => {
    expect(thriftServiceContractId('', 'OrderService')).toBe('thrift::OrderService/*');
  });
});
