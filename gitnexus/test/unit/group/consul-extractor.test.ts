import { expect, it } from 'vitest';
import Parser from 'tree-sitter';
import CSharp from 'tree-sitter-c-sharp';
import {
  csharpConsulConfig,
  csharpConsulEndpoints,
} from '../../../src/core/ingestion/languages/csharp/consul.js';

const parser = new Parser();
parser.setLanguage(CSharp);

function endpoints(body: string, type = 'IConsulClient') {
  const tree = parser.parse(`
    using Consul;
    class OrderClient {
      void Pay(${type} client, string name) {
        ${body}
      }
    }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  return csharpConsulEndpoints(tree);
}

it.each(['Health.Service', 'Health.ServiceAsync', 'Catalog.Service', 'Catalog.ServiceAsync'])(
  'recognizes a literal Consul %s lookup',
  (method) => {
    expect(endpoints(`client.${method}("payment-service");`)).toEqual([
      { serviceName: 'payment-service', role: 'consumer' },
    ]);
  },
);

it('ignores an unrelated client with the same method names', () => {
  expect(endpoints('client.Health.Service("payment-service");', 'OtherClient')).toEqual([]);
});

it('skips dynamic names, comments and registrations with only an ID', () => {
  expect(
    endpoints(`
    // client.Health.Service("payment-service");
    client.Health.Service(name);
    client.Catalog.Service($"payment-{name}");
    client.Agent.ServiceRegister(new AgentServiceRegistration { ID = "payment-service" });
  `),
  ).toEqual([]);
});

it('resolves fields in their declaring class and respects local shadowing', () => {
  const tree = parser.parse(`
    using Consul;
    class Orders {
      private readonly IConsulClient _client;
      public Orders(IConsulClient client) { _client = client; }
      void Lookup() { _client.Catalog.Service("catalog"); }
      void Shadow(OtherClient _client) {
        _client.Health.Service("wrong-parameter");
        this._client.Health.Service("explicit");
      }
      void Local() {
        var _client = new OtherClient();
        _client.Health.Service("wrong-local");
      }
    }
    class Unrelated {
      private OtherClient _client;
      void Lookup() { _client.Health.Service("wrong-class"); }
    }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  expect(csharpConsulEndpoints(tree)).toEqual([
    { serviceName: 'catalog', role: 'consumer' },
    { serviceName: 'explicit', role: 'consumer' },
  ]);
});

it('recognizes a typed discovery parameter and ignores dynamic service names', () => {
  expect(
    endpoints(
      `
    client.GetServiceUrlAsync("payments");
    client.GetServiceUrlAsync(name);
    client.Health.Service("unrelated");
  `,
      'IServiceDiscovery',
    ),
  ).toEqual([{ serviceName: 'payments', role: 'consumer' }]);
});

it('keeps discovery fields distinct from shadowing parameters and lookalike APIs', () => {
  const tree = parser.parse(`
    class Orders {
      private readonly IServiceDiscovery _discovery;
      void Lookup(OtherClient _discovery) {
        _discovery.GetServiceUrlAsync("wrong");
        this._discovery.GetServiceUrlAsync("orders");
      }
    }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  expect(csharpConsulEndpoints(tree)).toEqual([{ serviceName: 'orders', role: 'consumer' }]);
  expect(endpoints('client.GetServiceUrlAsync("wrong");')).toEqual([]);
});

it('collects only typed factory calls and explicitly discovery-enabled clients', () => {
  const tree = parser.parse(`
    class Startup {
      void Configure(IServiceCollection services, Other other, string dynamicName) {
        services.AddHttpClient("payments").AddServiceDiscovery();
        services.AddHttpClient("ordinary");
        services.AddHttpClient(dynamicName).AddServiceDiscovery();
        other.AddHttpClient("wrong").AddServiceDiscovery();
      }
      void Use(IHttpClientFactory factory, Other other, string dynamicName) {
        factory.CreateClient("payments");
        factory.CreateClient(dynamicName);
        other.CreateClient("wrong");
      }
    }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  const clients = { registrations: new Set<string>(), lookups: new Set<string>() };
  expect(csharpConsulEndpoints(tree, clients)).toEqual([]);
  expect([...clients.registrations]).toEqual(['payments']);
  expect([...clients.lookups]).toEqual(['payments']);
});

it('resolves constant fields and block-local strings without leaking shadowed names', () => {
  const tree = parser.parse(`
    using Consul;
    class Orders {
      private const string ServiceName = "payments";
      void Load(IConsulClient client) {
        const string Other = "users";
        client.Health.Service(ServiceName);
        client.Catalog.Service(Other);
        { const string ServiceName = "inventory"; client.Health.Service(ServiceName); }
      }
      void Ignore(IConsulClient client, string ServiceName) {
        client.Health.Service(ServiceName);
        var other = "dynamic";
        client.Health.Service(other);
      }
    }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  expect(csharpConsulEndpoints(tree).map((e) => e.serviceName)).toEqual([
    'payments',
    'users',
    'inventory',
  ]);
});

it('resolves a class-qualified constant even when the bare name is shadowed', () => {
  const tree = parser.parse(`
    using Consul;
    class Orders {
      private const string ServiceName = "payments";
      void Load(IConsulClient client, string ServiceName) {
        client.Health.Service(Orders.ServiceName);
        client.Catalog.Service(@Orders.@ServiceName);
        client.Health.Service(ServiceName);
      }
    }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  expect(csharpConsulEndpoints(tree).map((e) => e.serviceName)).toEqual(['payments', 'payments']);
});

it('rejects other owners, shadowed class names and nonconstant members', () => {
  const tree = parser.parse(`
    using Consul;
    class Orders {
      const string ServiceName = "payments";
      static string Dynamic = "users";
      void Load(IConsulClient client) {
        const string LocalName = "inventory";
        client.Health.Service(Other.ServiceName);
        client.Health.Service(Orders.Dynamic);
        client.Health.Service(Orders.LocalName);
      }
      void Shadow(IConsulClient client, Other @Orders) {
        client.Health.Service(Orders.ServiceName);
      }
    }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  expect(csharpConsulEndpoints(tree)).toEqual([]);
});

it('only treats services/<name> keys on Consul KV as discovery', () => {
  expect(
    endpoints(`
    client.KV.Get("services/users");
    client.KV.Get("services/users/password");
    client.KV.Get("credentials/users");
    client.KV.Get("services/");
    client.KV.Get(name);
  `),
  ).toEqual([{ serviceName: 'users', role: 'consumer' }]);
  expect(endpoints('client.KV.Get("services/wrong");', 'OtherClient')).toEqual([]);
});

it('reads only service identifiers under ServiceUrls and skips malformed settings', () => {
  const settings = csharpConsulConfig.readSettings(`{
    "ServiceUrls": { "Billing": "payments", "External": "https://example.com/pay", "Port": 5000 },
    "Other": { "Key": "private" }
  }`);
  expect([...settings]).toEqual([['serviceurls:billing', 'payments']]);
  expect(csharpConsulConfig.readSettings('{"ServiceUrls":{"Billing":"payments"}').size).toBe(0);
});

it('reads verbatim and raw C# literals without accepting interpolation', () => {
  expect(
    endpoints(`
    const string ServiceName = """payments""";
    client.Health.Service(@"orders");
    client.Catalog.Service(ServiceName);
    client.Health.Service($@"{name}");
    client.KV.Get("""services/users""");
  `).map((e) => e.serviceName),
  ).toEqual(['orders', 'payments', 'users']);
});

it('resolves captured clients and constants while respecting callback bindings', () => {
  const tree = parser.parse(`
    using Consul;
    class Orders {
      IConsulClient field;
      const string ServiceName = "payments";
      void Run(IConsulClient client) {
        Task.Run(() => client.Health.Service(ServiceName));
        Task.Run(delegate { field.Health.Service("captured"); });
        Run(field => field.Health.Service("wrong"));
        Run((OtherClient field) => field.Health.Service("wrong"));
        Run(ServiceName => field.Health.Service(ServiceName));
        Task.Run(() => { var field = new OtherClient(); field.Health.Service("wrong"); });
      }
    }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  expect(csharpConsulEndpoints(tree).map((e) => e.serviceName)).toEqual(['payments', 'captured']);
});

it('reads named service arguments without mistaking a tag for the service', () => {
  const tree = parser.parse(`
    using Consul;
    class Startup {
      void Setup(IServiceCollection services, IHttpClientFactory factory, IConsulClient client) {
        services.AddHttpClient(name: "payments").AddServiceDiscovery();
        factory.CreateClient(name: "payments");
        client.Health.Service(tag: "wrong", service: "orders");
        client.Health.Service(tag: "wrong");
      }
    }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  const clients = { registrations: new Set<string>(), lookups: new Set<string>() };
  expect(csharpConsulEndpoints(tree, clients)).toEqual([
    { serviceName: 'orders', role: 'consumer' },
  ]);
  expect([...clients.registrations]).toEqual(['payments']);
  expect([...clients.lookups]).toEqual(['payments']);
});

it('respects loop variables that shadow constant fields only inside the loop', () => {
  const tree = parser.parse(`
    using Consul;
    class Orders {
      const string ServiceName = "payments";
      void Run(IConsulClient client, string[] names) {
        foreach (var ServiceName in names) client.Health.Service(ServiceName);
        for (string ServiceName = Next(); ServiceName != null; ServiceName = Next())
          client.Health.Service(ServiceName);
        client.Health.Service(ServiceName);
      }
    }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  expect(csharpConsulEndpoints(tree)).toEqual([{ serviceName: 'payments', role: 'consumer' }]);
});

it('recognizes primary constructor clients without treating them as fields', () => {
  const tree = parser.parse(`
    using Consul;
    class Orders(IConsulClient client, IServiceDiscovery discovery) {
      void Load() {
        client.Health.Service("payments");
        discovery.GetServiceUrlAsync("users");
        this.client.Health.Service("wrong");
      }
    }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  expect(csharpConsulEndpoints(tree).map((e) => e.serviceName)).toEqual(['payments', 'users']);
});

it('resolves verbatim identifiers and respects equivalent shadowing names', () => {
  const tree = parser.parse(`
    using Consul;
    class Orders {
      IConsulClient client;
      void Load(IConsulClient @source, OtherClient @client) {
        const string @Name = "payments";
        source.Health.Service(Name);
        client.Health.Service("wrong");
        this.@client.Health.Service("explicit");
      }
    }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  expect(csharpConsulEndpoints(tree).map((e) => e.serviceName)).toEqual(['payments', 'explicit']);
});

it.each([
  'if (obj is OtherClient client) { } else return; client.Health.Service("wrong");',
  'switch (obj) { case OtherClient client: client.Health.Service("wrong"); break; }',
  'var result = obj switch { OtherClient client => client.Health.Service("wrong"), _ => null };',
])('keeps a pattern binding inside its enclosing scope: %s', (body) => {
  const tree = parser.parse(`
    using Consul;
    class Orders {
      IConsulClient client;
      void Load(object obj) {
        { ${body} }
        client.Health.Service("correct");
      }
    }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  expect(csharpConsulEndpoints(tree)).toEqual([{ serviceName: 'correct', role: 'consumer' }]);
});

it('allows comments in namespace imports and excludes static and alias imports', () => {
  const source = 'class Orders { void Load(IConsulClient c) { c.Health.Service("orders"); } }';
  expect(
    csharpConsulEndpoints(parser.parse('using /* discovery */ Consul;' + source)),
  ).toHaveLength(1);
  for (const directive of ['using static Consul;', 'using Alias = Consul;']) {
    expect(csharpConsulEndpoints(parser.parse(directive + source))).toEqual([]);
  }
});

it('keeps explicit foreach client types and skips unrelated loop variables', () => {
  expect(
    endpoints(`
    foreach (IConsulClient item in clients) item.Health.Service("payments");
    foreach (OtherClient item in others) item.Health.Service("wrong");
  `),
  ).toEqual([{ serviceName: 'payments', role: 'consumer' }]);
});

it('limits a namespace import to its own declaration and nested scopes', () => {
  const tree = parser.parse(`
    namespace A { using Consul;
      namespace Nested { class C { void Run(IConsulClient c) { c.Health.Service("payments"); } } }
    }
    namespace B { class C { void Run(IConsulClient c) { c.Health.Service("wrong"); } } }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  expect(csharpConsulEndpoints(tree)).toEqual([{ serviceName: 'payments', role: 'consumer' }]);
});

it('recognizes guarded calls on nullable clients', () => {
  expect(
    endpoints('if (client != null) client.Health.Service("payments");', 'IConsulClient?'),
  ).toEqual([{ serviceName: 'payments', role: 'consumer' }]);
});

it('accepts qualified Consul registrations and excludes lookalikes', () => {
  expect(
    endpoints(`
    client.Agent.ServiceRegister(new Consul.AgentServiceRegistration { Name = "payments" });
    client.Agent.ServiceRegister(new Other.AgentServiceRegistration { Name = "wrong" });
  `),
  ).toEqual([{ serviceName: 'payments', role: 'provider' }]);
});

it('recognizes qualified Consul clients without a using directive', () => {
  const tree = parser.parse(`
    class C { void Run(Consul.IConsulClient c, global::Consul.ConsulClient? other, Other.IConsulClient unrelated) {
      c.Health.Service("payments");
      if (other != null) other.Catalog.Service("orders");
      unrelated.Health.Service("wrong");
    } }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  expect(csharpConsulEndpoints(tree)).toEqual([
    { serviceName: 'payments', role: 'consumer' },
    { serviceName: 'orders', role: 'consumer' },
  ]);
});

it.each(['while (obj is OtherClient client)', 'for (; obj is OtherClient client; )'])(
  'restores the field after %s',
  (loop) => {
    const tree = parser.parse(`
      using Consul;
      class C { IConsulClient client; void Run(object obj) {
        ${loop} { client.Health.Service("wrong"); break; }
        client.Health.Service("payments");
      } }
    `);
    expect(tree.rootNode.hasError).toBe(false);
    expect(csharpConsulEndpoints(tree)).toEqual([{ serviceName: 'payments', role: 'consumer' }]);
  },
);

it('collects named typed HTTP registrations with discovery enabled', () => {
  const tree = parser.parse(`
    class Startup { void Configure(IServiceCollection services) {
      services.AddHttpClient<PaymentsClient>("payments").AddServiceDiscovery();
      services.AddHttpClient<OtherClient>("other");
    } }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  const clients = { registrations: new Set<string>(), lookups: new Set<string>() };
  csharpConsulEndpoints(tree, clients);
  expect([...clients.registrations]).toEqual(['payments']);
});

it('recognizes qualified framework types in named client discovery', () => {
  const tree = parser.parse(`
    class Startup { void Configure(Microsoft.Extensions.DependencyInjection.IServiceCollection services,
                                  System.Net.Http.IHttpClientFactory? factory) {
      services.AddHttpClient("payments").AddServiceDiscovery();
      if (factory != null) factory.CreateClient("payments");
    } }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  const clients = { registrations: new Set<string>(), lookups: new Set<string>() };
  csharpConsulEndpoints(tree, clients);
  expect([...clients.registrations]).toEqual(['payments']);
  expect([...clients.lookups]).toEqual(['payments']);
});

it.each(['OtherClient', 'var'])('respects an out %s declaration shadowing a field', (type) => {
  const tree = parser.parse(`
    using Consul;
    class C { IConsulClient client; void Run() {
      if (TryGet(out ${type} client)) client.Health.Service("wrong");
      this.client.Health.Service("payments");
    } }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  expect(csharpConsulEndpoints(tree)).toEqual([{ serviceName: 'payments', role: 'consumer' }]);
});

it('respects recursive patterns that hide a Consul field', () => {
  const tree = parser.parse(`
    using Consul;
    class C { IConsulClient client; void Run(object obj) {
      if (obj is OtherClient { } client) client.Health.Service("wrong");
      this.client.Health.Service("payments");
    } }
  `);
  expect(tree.rootNode.hasError).toBe(false);
  expect(csharpConsulEndpoints(tree)).toEqual([{ serviceName: 'payments', role: 'consumer' }]);
});
