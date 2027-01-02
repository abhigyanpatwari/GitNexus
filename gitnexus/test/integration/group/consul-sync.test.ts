import { expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  closeBridgeDb,
  openBridgeDbReadOnly,
  queryBridge,
} from '../../../src/core/group/bridge-db.js';
import { ConsulExtractor } from '../../../src/core/group/extractors/consul-extractor.js';
import { parseGroupConfig } from '../../../src/core/group/config-parser.js';
import { GroupService } from '../../../src/core/group/service.js';
import { syncGroup } from '../../../src/core/group/sync.js';

vi.mock('../../../src/core/lbug/pool-adapter.js', () => ({
  initLbug: async () => {},
  pinRepo: () => () => {},
  executeParameterized: async () => [],
  getMaxResidentRepos: () => 5,
}));

vi.mock('../../../src/storage/repo-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/storage/repo-manager.js')>()),
  readRegistryStrict: async () => [],
  readRegistry: async () => [],
}));

function config(enabled: boolean) {
  return parseGroupConfig(`
version: 1
name: discovery
repos:
  orders: orders
  payments: payments
detect:
  http: true
  consul: ${enabled}
  workspace_deps: false
`);
}

it.each([
  { enabled: true, registration: 'payment-service', expected: [['orders', 'payments', 'exact']] },
  { enabled: true, registration: 'inventory-service', expected: [] },
  { enabled: false, registration: 'payment-service', expected: [] },
])(
  'matches Consul lookup with registration=$registration and enabled=$enabled',
  async ({ enabled, registration, expected }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'group-consul-'));
    try {
      for (const member of ['orders', 'payments']) fs.mkdirSync(path.join(home, member));
      fs.writeFileSync(
        path.join(home, 'orders/OrderClient.cs'),
        `
using Consul;
using System.Net.Http;
using System.Threading.Tasks;
class OrderClient {
  public async Task Pay(IConsulClient consul, HttpClient http) {
    var response = await consul.Health.Service("payment-service");
    var service = response.Response[0].Service;
    await http.GetAsync($"http://{service.Address}:{service.Port}/pay");
  }
}`,
      );
      fs.writeFileSync(
        path.join(home, 'payments/Startup.cs'),
        `
using Consul;
using System.Threading.Tasks;
class Startup {
  public async Task Register(IConsulClient consul) {
    await consul.Agent.ServiceRegister(new AgentServiceRegistration {
      Name = "${registration}", Address = "localhost", Port = 5000
    });
  }
}`,
      );
      const opts = {
        skipWrite: true,
        resolveRepoHandle: async (id: string, repo: string) => ({
          id,
          path: repo,
          repoPath: path.join(home, repo),
          storagePath: path.join(home, repo, '.gitnexus'),
        }),
      };
      const result = await syncGroup(config(enabled), opts);
      expect(result.failedRepos).toEqual([]);
      expect(result.missingRepos).toEqual([]);

      expect(
        result.crossLinks.map((link) => [link.from.repo, link.to.repo, link.matchType]),
      ).toEqual(expected);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
);

it.each([
  { discovery: true, owner: undefined, registered: true, enabled: true, expected: ['legacy'] },
  { discovery: true, owner: 'users', registered: false, enabled: true, expected: ['users'] },
  { discovery: true, owner: 'users', registered: false, enabled: false, expected: [] },
  { owner: undefined, registered: true, enabled: true, expected: ['legacy'] },
  { owner: undefined, registered: false, enabled: true, expected: [] },
  { owner: 'users', registered: false, enabled: true, expected: ['users'] },
  { owner: 'users', registered: true, enabled: true, expected: ['users'] },
  { owner: 'legacy', registered: true, enabled: true, expected: ['legacy'] },
  { owner: 'users', registered: false, enabled: false, expected: [] },
])(
  'resolves injected lookups with discovery=$discovery, owner=$owner, registered=$registered, enabled=$enabled',
  async ({ discovery = false, owner, registered, enabled, expected }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'consul-map-'));
    try {
      const group = parseGroupConfig(`
version: 1
name: discovery
repos:
  orders: order-index
  users: user-index
  legacy: old-index
detect:
  consul: ${enabled}
  workspace_deps: false
${owner ? `consul_services: {user-service: ${owner}}` : ''}
`);
      for (const member of Object.keys(group.repos)) fs.mkdirSync(path.join(home, member));
      fs.writeFileSync(
        path.join(home, 'orders/Orders.cs'),
        discovery
          ? `
using System.Net.Http;
using System.Threading.Tasks;
class Orders {
  private readonly IServiceDiscovery _serviceDiscovery;
  public Orders(IServiceDiscovery discovery) { _serviceDiscovery = discovery; }
  public async Task Get(HttpClient http) {
    var url = await _serviceDiscovery.GetServiceUrlAsync("user-service");
    await http.GetAsync($"{url}/api/users");
  }
}`
          : `
using Consul;
using System.Net.Http;
using System.Threading.Tasks;
class Orders {
  private readonly IConsulClient _consulClient;
  public Orders(IConsulClient client) { _consulClient = client; }
  public async Task Get(HttpClient http) {
    var services = await _consulClient.Health.Service("user-service", string.Empty, true);
    var entry = services.Response[0];
    await http.GetAsync($"http://{entry.Service.Address}:{entry.Service.Port}/api/users");
  }
}`,
      );
      if (registered) {
        fs.writeFileSync(
          path.join(home, 'legacy/Register.cs'),
          `
using Consul;
class Startup {
  void Register(IConsulClient client) {
    client.Agent.ServiceRegister(new AgentServiceRegistration { Name = "user-service" });
  }
}`,
        );
      }
      const result = await syncGroup(group, {
        skipWrite: true,
        resolveRepoHandle: async (id, member) => ({
          id,
          path: member,
          repoPath: path.join(home, member),
          storagePath: path.join(home, member, '.gitnexus'),
        }),
      });
      expect(result.failedRepos).toEqual([]);
      expect(result.missingRepos).toEqual([]);
      expect(
        result.crossLinks.map((link) => [link.from.repo, link.to.repo, link.contractId]),
      ).toEqual(expected.map((repo) => ['orders', repo, 'consul::user-service']));
      const providers = result.contracts.filter(
        (c) => c.type === 'consul' && c.role === 'provider',
      );
      expect(providers.map((c) => c.repo)).toEqual(expected);
      if (enabled && registered && owner === 'legacy') {
        expect(providers[0].symbolRef.filePath).toBe('Register.cs');
      }
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
);

it.each(['[]', 'null', '{user-service: missing}', '{user-service: 1}', '{"": users}'])(
  'rejects an invalid Consul service mapping %s',
  (mapping) => {
    expect(() =>
      parseGroupConfig(`version: 1
name: discovery
repos: {users: user-index}
consul_services: ${mapping}`),
    ).toThrow(/consul_services/);
  },
);

// Windows cannot reliably reopen a native bridge read-only after a write in this process.
it.skipIf(process.platform === 'win32')(
  'persists Consul links and lists both registered and mapped services after sync',
  async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'consul-bridge-'));
    const groupDir = path.join(home, 'groups', 'discovery');
    vi.stubEnv('GITNEXUS_HOME', home);
    try {
      const group = parseGroupConfig(`
version: 1
name: discovery
repos: {orders: orders, payments: payments}
detect: {consul: true, workspace_deps: false}
consul_services: {refunds: payments}
`);
      fs.mkdirSync(groupDir, { recursive: true });
      for (const repo of Object.keys(group.repos)) fs.mkdirSync(path.join(home, repo));
      fs.writeFileSync(
        path.join(home, 'orders/Orders.cs'),
        `
using Consul;
class Orders {
  private readonly IConsulClient _client;
  public Orders(IConsulClient client) { _client = client; }
  void Lookup() {
    _client.Health.Service("charges", string.Empty, true);
    _client.Catalog.Service("refunds");
  }
}`,
      );
      fs.writeFileSync(
        path.join(home, 'payments/Register.cs'),
        `
using Consul;
class Payments {
  void Register(IConsulClient client) {
    client.Agent.ServiceRegister(new AgentServiceRegistration { Name = "charges" });
  }
}`,
      );
      const result = await syncGroup(group, {
        groupDir,
        resolveRepoHandle: async (id, member) => ({
          id,
          path: member,
          repoPath: path.join(home, member),
          storagePath: path.join(home, member, '.gitnexus'),
        }),
      });
      expect(result.failedRepos).toEqual([]);
      expect(result.crossLinks).toHaveLength(2);

      const service = new GroupService({
        resolveRepo: vi.fn(),
        impact: vi.fn(),
        impactByUid: vi.fn(),
        query: vi.fn(),
        context: vi.fn(),
      });
      const listing = await service.groupContracts({ name: 'discovery', type: 'consul' });
      expect(listing).toMatchObject({
        contracts: expect.arrayContaining([
          expect.objectContaining({
            repo: 'payments',
            contractId: 'consul::charges',
            role: 'provider',
          }),
          expect.objectContaining({
            repo: 'payments',
            contractId: 'consul::refunds',
            role: 'provider',
          }),
        ]),
        crossLinks: result.crossLinks.map(({ contractId, from, to }) => ({
          contractId,
          from: { repo: from.repo, symbolUid: from.symbolUid },
          to: { repo: to.repo, symbolUid: to.symbolUid },
        })),
      });

      const bridge = await openBridgeDbReadOnly(groupDir);
      if (!bridge) throw new Error('Expected a readable Consul bridge');
      try {
        const rows = await queryBridge(
          bridge,
          `
          MATCH (a:Contract)-[l:ContractLink]->(b:Contract)
          WHERE a.repo = 'orders' AND b.repo = 'payments'
            AND a.role = 'consumer' AND b.role = 'provider'
            AND a.contractId = l.contractId AND b.contractId = l.contractId
          RETURN l.contractId AS serviceId, b.filePath AS providerFile
          ORDER BY serviceId
        `,
        );
        expect(rows).toEqual([
          { serviceId: 'consul::charges', providerFile: 'Register.cs' },
          { serviceId: 'consul::refunds', providerFile: '' },
        ]);
      } finally {
        await closeBridgeDb(bridge);
      }
    } finally {
      vi.unstubAllEnvs();
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
);

it.each([
  { name: 'payments', discovery: true, expected: ['OrderClient.cs'] },
  { name: 'payments', discovery: false, expected: [] },
  { name: 'inventory', discovery: true, expected: [] },
])(
  'matches CreateClient only for a discovery-enabled registration ($name, $discovery)',
  async ({ name, discovery, expected }) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'consul-http-'));
    try {
      for (const member of ['orders', 'payments']) fs.mkdirSync(path.join(home, member));
      fs.writeFileSync(
        path.join(home, 'orders/Startup.cs'),
        `
class Startup {
  void ConfigureServices(IServiceCollection services) {
    services.AddDiscoveryClient(Configuration);
    services.AddHttpClient("${name}")${discovery ? '.AddServiceDiscovery()' : ''};
  }
}`,
      );
      fs.writeFileSync(
        path.join(home, 'orders/OrderClient.cs'),
        `
class OrderClient {
  private readonly IHttpClientFactory _httpClientFactory;
  public OrderClient(IHttpClientFactory factory) { _httpClientFactory = factory; }
  void Pay() {
    var client = _httpClientFactory.CreateClient("payments");
    client.GetAsync("/pay");
  }
}`,
      );
      const result = await syncGroup(
        parseGroupConfig(`
version: 1
name: discovery
repos: {orders: orders, payments: payments}
detect: {consul: true, workspace_deps: false}
consul_services: {payments: payments}
`),
        {
          skipWrite: true,
          resolveRepoHandle: async (id, member) => ({
            id,
            path: member,
            repoPath: path.join(home, member),
            storagePath: path.join(home, member, '.gitnexus'),
          }),
        },
      );
      expect(result.failedRepos).toEqual([]);
      const links = result.crossLinks.filter((link) => link.type === 'consul');
      expect(
        links.map((link) => [link.from.symbolRef.filePath, link.to.repo, link.contractId]),
      ).toEqual(expected.map((file) => [file, 'payments', 'consul::payments']));
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
);

it('links constants, configuration and KV keys to the owning repositories', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'consul-settings-'));
  try {
    const group = parseGroupConfig(`
version: 1
name: discovery
repos: {orders: orders, payments: payments, users: users, stock: stock}
detect: {consul: true, workspace_deps: false}
consul_services: {billing: payments, accounts: users, inventory: stock}
`);
    for (const member of Object.keys(group.repos)) fs.mkdirSync(path.join(home, member));
    fs.mkdirSync(path.join(home, 'orders/src'));
    fs.writeFileSync(
      path.join(home, 'orders/appsettings.json'),
      JSON.stringify({
        ServiceUrls: {
          Users: 'accounts',
          Other: 'wrong',
          Dynamic: '${HOST}',
          Endpoint: 'https://example.com/private',
        },
        Secrets: { Key: 'sensitive' },
      }),
    );
    fs.writeFileSync(
      path.join(home, 'orders/src/Client.cs'),
      `
using Consul;
class Client {
  private const string Payments = "billing";
  void Lookup(IConsulClient client, IConfiguration config, Other dictionary) {
    client.Health.Service(Payments);
    client.Catalog.Service(config["ServiceUrls:Users"]);
    client.KV.Get("services/inventory");
    client.Health.Service(config["ServiceUrls:Missing"]);
    client.Health.Service(config["ServiceUrls:Endpoint"]);
    client.Health.Service(config["ServiceUrls:Dynamic"]);
    client.Health.Service(config["Secrets:Key"]);
    client.Health.Service(dictionary["ServiceUrls:Other"]);
  }
}`,
    );
    const result = await syncGroup(group, {
      skipWrite: true,
      resolveRepoHandle: async (id, member) => ({
        id,
        path: member,
        repoPath: path.join(home, member),
        storagePath: path.join(home, member, '.gitnexus'),
      }),
    });
    expect(result.failedRepos).toEqual([]);
    const links = result.crossLinks.filter((link) => link.type === 'consul');
    expect(links.map((link) => [link.contractId, link.to.repo]).sort()).toEqual([
      ['consul::accounts', 'users'],
      ['consul::billing', 'payments'],
      ['consul::inventory', 'stock'],
    ]);
    expect(
      result.contracts.filter((c) => c.type === 'consul' && c.role === 'consumer'),
    ).toHaveLength(3);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it('skips oversized Consul sources and still extracts smaller files', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'group-consul-size-'));
  vi.stubEnv('GITNEXUS_MAX_FILE_SIZE', '1');
  try {
    const source =
      'using Consul; class A { void Run(IConsulClient client) { client.Health.Service("orders"); } }';
    fs.writeFileSync(path.join(home, 'Small.cs'), source);
    fs.writeFileSync(path.join(home, 'Large.cs'), source.padEnd(1025));
    const contracts = await new ConsulExtractor().extract(null, home, {
      id: 'orders',
      path: 'orders',
      repoPath: home,
      storagePath: path.join(home, '.gitnexus'),
    });
    expect(contracts.map((c) => c.symbolRef.filePath)).toEqual(['Small.cs']);
  } finally {
    vi.unstubAllEnvs();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

it.each([
  ['Startup.CS', 'using Consul;'],
  ['Startup.cs', ''],
])(
  'recognizes %s and confines global imports to their own project',
  async (filename, localImport) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'group-consul-import-'));
    try {
      const source =
        'class Orders { void Load(IConsulClient c) { c.Health.Service("payments"); } }';
      for (const dir of ['app', 'other']) {
        fs.mkdirSync(path.join(home, dir, 'src'), { recursive: true });
        fs.writeFileSync(path.join(home, dir, dir + '.csproj'), '<Project />');
      }
      fs.writeFileSync(path.join(home, 'app/src', filename), localImport + source);
      fs.writeFileSync(path.join(home, 'other/src/Other.cs'), source);
      fs.writeFileSync(path.join(home, 'other/Usings.cs'), 'using Consul;');
      if (!localImport)
        fs.writeFileSync(path.join(home, 'app/Shared.cs'), 'global using /* shared */ Consul;');
      const contracts = await new ConsulExtractor().extract(null, home, {
        id: 'orders',
        path: 'orders',
        repoPath: home,
        storagePath: path.join(home, '.gitnexus'),
      });
      expect(contracts.map((c) => c.symbolRef.filePath)).toEqual(['app/src/' + filename]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  },
);

it('isolates discovery registrations across two projects using the same client name', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'consul-projects-'));
  try {
    fs.mkdirSync(path.join(home, 'payments'));
    for (const project of ['A', 'B']) {
      const dir = path.join(home, 'orders', project);
      fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
      fs.writeFileSync(path.join(dir, project + '.csproj'), '<Project />');
      fs.writeFileSync(
        path.join(dir, 'src/Use.cs'),
        'class Use { void Pay(IHttpClientFactory factory) { factory.CreateClient("payments"); } }',
      );
    }
    fs.writeFileSync(
      path.join(home, 'orders/A/Startup.cs'),
      `class Startup {
        void Configure(IServiceCollection services) {
          services.AddHttpClient("payments").AddServiceDiscovery();
        }
      }`,
    );
    const result = await syncGroup(
      { ...config(true), consul_services: { payments: 'payments' } },
      {
        skipWrite: true,
        resolveRepoHandle: async (id, member) => ({
          id,
          path: member,
          repoPath: path.join(home, member),
          storagePath: path.join(home, member, '.gitnexus'),
        }),
      },
    );
    expect(result.failedRepos).toEqual([]);
    const links = result.crossLinks.filter((link) => link.type === 'consul');
    expect(
      links.map((link) => [link.from.symbolRef.filePath, link.to.repo, link.contractId]),
    ).toEqual([['A/src/Use.cs', 'payments', 'consul::payments']]);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
