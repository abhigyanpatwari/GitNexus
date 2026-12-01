import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Parser from 'tree-sitter';
import { SWIFT_HTTP_PLUGIN } from '../../../src/core/group/extractors/http-patterns/swift.js';
import { getPluginForFile } from '../../../src/core/group/extractors/http-patterns/index.js';
import { HttpRouteExtractor } from '../../../src/core/group/extractors/http-route-extractor.js';

// tree-sitter-swift is vendored; skip rather than fail where its native
// binding is unavailable, the same way the Kotlin suites do.
const describeSwift = SWIFT_HTTP_PLUGIN ? describe : describe.skip;

function plugin() {
  if (!SWIFT_HTTP_PLUGIN) throw new Error('tree-sitter-swift unavailable');
  return SWIFT_HTTP_PLUGIN;
}

describeSwift('Swift HTTP consumer plugin (#1677)', () => {
  const parser = new Parser();
  if (SWIFT_HTTP_PLUGIN) parser.setLanguage(SWIFT_HTTP_PLUGIN.language);

  // Receivers count only once identified as HTTP clients, so every snippet
  // runs after declarations that make `client`, `api`, `session`, ... clients.
  const PRELUDE = `import Alamofire
protocol APIClientProtocol {}
final class APIClient: APIClientProtocol {
  static let shared = APIClient()
  let urlSession = URLSession.shared
}
enum RelayClient { static let urlSession = URLSession.shared }
final class NetworkManager {
  static let shared = NetworkManager()
  let urlSession = URLSession.shared
}
final class ImageCache {}
final class ResponseCache {}
final class SessionStore {}
struct Holder { let apiClient: APIClientProtocol }
let client = APIClient()
let api: APIClient = .shared
let session = Session.default
let cache = ImageCache()
let apiCache = ResponseCache()
let sessionStore = SessionStore()
`;

  const scan = (body: string, prelude = PRELUDE) =>
    plugin()
      .scan(parser.parse(`${prelude}func caller() async throws {\n${body}\n}\n`))
      .map(({ method, path, framework }) => ({ method, path, framework }));

  it('is registered for .swift files', () => {
    expect(getPluginForFile('Sources/App/RelayClient.swift')).toBe(SWIFT_HTTP_PLUGIN);
  });

  it('reads the verb from a wrapper method name and the path from a labeled path: argument', () => {
    expect(
      scan(`
        _ = try await RelayClient.get(path: "/api/customers")
        _ = try await RelayClient.post(path: "/api/devices/register", body: Data())
      `),
    ).toEqual([
      { method: 'GET', path: '/api/customers', framework: 'swift-wrapper' },
      { method: 'POST', path: '/api/devices/register', framework: 'swift-wrapper' },
    ]);
  });

  it('reads a positional first argument and a labeled url: argument', () => {
    expect(
      scan(`
        _ = try await client.put("/api/users/me", body: data)
        _ = try await client.delete(id: 3, url: "https://api.example.com/v1/items")
      `),
    ).toEqual([
      { method: 'PUT', path: '/api/users/me', framework: 'swift-wrapper' },
      { method: 'DELETE', path: 'https://api.example.com/v1/items', framework: 'swift-wrapper' },
    ]);
  });

  it('turns string interpolation into ${} placeholders the normalizer understands', () => {
    expect(
      scan(`
        _ = try await api.patch(path: "/api/users/\\(user.id)/settings")
        _ = try await api.get("\\(baseURL)/api/orders")
      `),
    ).toEqual([
      { method: 'PATCH', path: '/api/users/${p}/settings', framework: 'swift-wrapper' },
      { method: 'GET', path: '${p}/api/orders', framework: 'swift-wrapper' },
    ]);
  });

  it('reads Alamofire request verbs, defaulting to GET and widening a variable verb to *', () => {
    expect(
      scan(`
        AF.request("https://api.example.com/v1/items")
        AF.request("/v1/items", method: .post, parameters: p)
        session.request("/v1/items/\\(id)", method: HTTPMethod.delete)
        AF.request("/v1/items", method: verb)
      `),
    ).toEqual([
      { method: 'GET', path: 'https://api.example.com/v1/items', framework: 'swift-request' },
      { method: 'POST', path: '/v1/items', framework: 'swift-request' },
      { method: 'DELETE', path: '/v1/items/${p}', framework: 'swift-request' },
      { method: '*', path: '/v1/items', framework: 'swift-request' },
    ]);
  });

  it('keeps every readable method: verb, including HEAD, instead of widening to *', () => {
    expect(
      scan(`
        AF.request("/v1/items", method: .head)
        AF.request("/v1/items", method: HTTPMethod.options)
        _ = try await client.request(method: "trace", path: "/v1/items")
      `),
    ).toEqual([
      { method: 'HEAD', path: '/v1/items', framework: 'swift-request' },
      { method: 'OPTIONS', path: '/v1/items', framework: 'swift-request' },
      { method: 'TRACE', path: '/v1/items', framework: 'swift-request' },
    ]);
  });

  it('drops a readable unsupported method, but widens a method it cannot read to *', () => {
    expect(
      scan(`
        AF.request("/v1/items", method: .query)
        AF.request("/v1/items", method: HTTPMethod.custom)
        AF.request("/v1/items", method: "FOO")
        AF.request("/v1/items", method: verb)
        AF.request("/v1/items", method: config.method)
      `),
    ).toEqual([
      { method: '*', path: '/v1/items', framework: 'swift-request' },
      { method: '*', path: '/v1/items', framework: 'swift-request' },
    ]);
  });

  it('defaults request to GET on Alamofire AF and Session, not on arbitrary wrappers', () => {
    expect(
      scan(`
        Alamofire.AF.request("/v1/a")
        _ = session.request("/v1/b")
        _ = Session.default.request("/v1/c")
        _ = try await client.request("/v1/d")
      `),
    ).toEqual([
      { method: 'GET', path: '/v1/a', framework: 'swift-request' },
      { method: 'GET', path: '/v1/b', framework: 'swift-request' },
      { method: 'GET', path: '/v1/c', framework: 'swift-request' },
      { method: '*', path: '/v1/d', framework: 'swift-request' },
    ]);
  });

  it('reads a labeled string method: and path: on a request wrapper', () => {
    expect(
      scan(`
        _ = try await client.request(method: "POST", path: "/api/users")
        _ = try await client.request(method: "patch", url: "/api/users/\\(id)")
      `),
    ).toEqual([
      { method: 'POST', path: '/api/users', framework: 'swift-request' },
      { method: 'PATCH', path: '/api/users/${p}', framework: 'swift-request' },
    ]);
  });

  it('ignores Object.prototype names as verbs and as method: values', () => {
    expect(
      scan(`
        _ = client.constructor("/api/x")
        _ = client.toString("/api/x")
        _ = client.hasOwnProperty(path: "/api/x")
        AF.request("/api/x", method: "constructor")
      `),
    ).toEqual([]);
  });

  it('decodes Swift escapes so an escaped static path is not a placeholder', () => {
    expect(
      scan(`
        _ = try await client.get("/api/\\u{75}sers")
        _ = try await client.get(path: "/api/users/\\(id)/\\u{6F}rders")
        _ = try await client.get("/api/a\\\\b")
        _ = try await client.get("/api/\\u{110000}")
      `),
    ).toEqual([
      { method: 'GET', path: '/api/users', framework: 'swift-wrapper' },
      { method: 'GET', path: '/api/users/${p}/orders', framework: 'swift-wrapper' },
      { method: 'GET', path: '/api/a\\b', framework: 'swift-wrapper' },
    ]);
  });

  it('requires an identified HTTP-client receiver, never a name that only sounds like one', () => {
    expect(
      scan(`
        _ = cache.get("/api/users")
        _ = apiCache.get("/api/users")
        _ = sessionStore.post(path: "/api/users")
        _ = httpClient.get("/api/users")
        _ = dataLoader.request("/api/users", method: .get)
        _ = viewModel.client.get("/api/users")
      `),
    ).toEqual([]);
  });

  it('identifies clients statically, through a protocol, and through local bindings', () => {
    expect(
      scan(`
        _ = try await self.apiClient.get("/api/a")
        _ = try await NetworkManager.shared.put("/api/b")
        _ = try await APIClient.shared.delete("/api/c")
        let svc: APIClient = .shared
        _ = try await svc.patch(path: "/api/d")
        func load(using backend: APIClientProtocol) async throws {
          _ = try await backend.post("/api/e")
        }
        _ = try await client?.get("/api/f")
      `),
    ).toEqual([
      { method: 'GET', path: '/api/a', framework: 'swift-wrapper' },
      { method: 'PUT', path: '/api/b', framework: 'swift-wrapper' },
      { method: 'DELETE', path: '/api/c', framework: 'swift-wrapper' },
      { method: 'PATCH', path: '/api/d', framework: 'swift-wrapper' },
      { method: 'POST', path: '/api/e', framework: 'swift-wrapper' },
      { method: 'GET', path: '/api/f', framework: 'swift-wrapper' },
    ]);
  });

  it('recognizes struct, enum, actor and extension client types, not only classes', () => {
    const prelude = `struct StructClient { let urlSession = URLSession.shared }
enum EnumClient { static let urlSession = URLSession.shared }
actor ActorClient { let urlSession = URLSession.shared }
final class ExtendedClient {}
extension ExtendedClient { func make() -> URLRequest { URLRequest(url: base) } }
`;
    expect(
      scan(
        `
        _ = try await StructClient.get("/s")
        _ = try await EnumClient.post("/e")
        _ = try await ActorClient.put("/a")
        _ = try await ExtendedClient.delete("/x")
      `,
        prelude,
      ),
    ).toEqual([
      { method: 'GET', path: '/s', framework: 'swift-wrapper' },
      { method: 'POST', path: '/e', framework: 'swift-wrapper' },
      { method: 'PUT', path: '/a', framework: 'swift-wrapper' },
      { method: 'DELETE', path: '/x', framework: 'swift-wrapper' },
    ]);
  });

  it("keeps the other files' client types when one prepareRepo parse fails", async () => {
    const sources: Record<string, string> = {
      'Broken.swift': 'final class BrokenClient { let urlSession = URLSession.shared }',
      'Good.swift': 'final class GoodClient { let urlSession = URLSession.shared }',
    };
    const context = await plugin().prepareRepo?.({
      repoPath: '/repo',
      files: Object.keys(sources),
      parser: new Parser(),
      readFile: (rel) => sources[rel] ?? null,
      // Stands in for parseSourceSafe's ParseTimeoutError on one file.
      parseSource: (p, src) => {
        if (src.includes('BrokenClient')) throw new Error('parse timeout');
        return p.parse(src);
      },
    });
    const caller = parser.parse(
      'func f() async throws { _ = try await GoodClient.get("/api/users") }',
    );
    expect(
      plugin()
        .scan(caller, context)
        .map((d) => [d.method, d.path]),
    ).toEqual([['GET', '/api/users']]);
  });

  it('rejects a name the file also binds to a non-client type', () => {
    const prelude = `final class APIClient { let urlSession = URLSession.shared }
final class ImageCache {}
struct A { let client: APIClient }
struct B { let client: ImageCache }
`;
    expect(scan('_ = client.get("/api/users")', prelude)).toEqual([]);
  });

  it('treats Session as a client only in a file that imports Alamofire', () => {
    const call = 'session.request("/v1/items", method: .post)';
    expect(scan(call, 'final class Session {}\nlet session = Session()\n')).toEqual([]);
    expect(scan(call, 'import Alamofire\nlet session = Session()\n')).toEqual([
      { method: 'POST', path: '/v1/items', framework: 'swift-request' },
    ]);
    // A file's own Session shadows Alamofire's even when the module is imported.
    expect(
      scan(call, 'import Alamofire\nfinal class Session {}\nlet session = Session()\n'),
    ).toEqual([]);
  });

  it('treats AF as Alamofire only when imported and not shadowed by the file', () => {
    const call = 'AF.request("/v1/items")\nAlamofire.AF.request("/v2/items")';
    expect(scan(call, '')).toEqual([]);
    expect(scan(call, 'import Alamofire\n')).toEqual([
      { method: 'GET', path: '/v1/items', framework: 'swift-request' },
      { method: 'GET', path: '/v2/items', framework: 'swift-request' },
    ]);
    // Its own AF type or binding shadows the bare name, not the qualified one.
    expect(scan(call, 'import Alamofire\nenum AF {}\n')).toEqual([
      { method: 'GET', path: '/v2/items', framework: 'swift-request' },
    ]);
    expect(scan(call, 'import Alamofire\nlet AF = Recorder()\n')).toEqual([
      { method: 'GET', path: '/v2/items', framework: 'swift-request' },
    ]);
  });

  it('ignores calls whose literal is not a URL path, and non-literal paths', () => {
    expect(
      scan(`
        let token = cache.get("authToken")
        _ = try await client.get("//api.example.com/v1/items")
        _ = try await client.get("\\(base)//v1/items")
        defaults.post("didLogin")
        _ = try await client.get(path: endpoint)
        _ = try await client.get(User.self, "/api/users")
        _ = get("/api/users")
        _ = client.fetch("/api/users")
      `),
    ).toEqual([]);
  });

  it('reports the call-site line, not the line of a wrapped path argument', () => {
    const tree = parser.parse(
      'final class APIClient { let urlSession = URLSession.shared }\nlet client = APIClient()\n' +
        'func b() async throws {\n  _ = try await client.post(\n    path: "/x",\n    body: d\n  )\n}\n',
    );
    expect(plugin().scan(tree)[0].line).toBe(4);
  });
});

describeSwift('HttpRouteExtractor with Swift sources', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('emits contracts for a client type declared in another file, not for a cache', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-swift-http-'));
    dir = root;
    fs.mkdirSync(path.join(root, 'Sources'), { recursive: true });
    const write = (rel: string, src: string) => fs.writeFileSync(path.join(root, rel), src);
    // The client type is only known from RelayClient.swift, so Caller.swift's
    // calls resolve through prepareRepo's repo-wide pass.
    write(
      'Sources/RelayClient.swift',
      `import Foundation

enum RelayClient {
    static func get(path: String) async throws -> Data {
        try await URLSession.shared.data(from: URL(string: path)!).0
    }
    static func post(path: String, body: Data) async throws -> Data { body }
}
`,
    );
    write(
      'Sources/ResponseCache.swift',
      'final class ResponseCache { func get(_ key: String) -> Data? { nil } }\n',
    );
    write(
      'Sources/Caller.swift',
      `let apiCache = ResponseCache()

func loadCustomer(id: Int) async throws {
    _ = try await RelayClient.get(path: "/api/customers/\\(id)")
    _ = try await RelayClient.post(path: "/api/devices/register", body: Data())
    _ = apiCache.get("/api/users")
}
`,
    );

    const contracts = await new HttpRouteExtractor().extract(null, root, {
      id: 'ios-app',
      path: 'test/ios',
      repoPath: root,
      storagePath: path.join(root, '.gitnexus'),
    });
    const ids = contracts
      .filter((c) => c.role === 'consumer')
      .map((c) => c.contractId)
      .sort();
    expect(ids).toEqual(['http::GET::/api/customers/{param}', 'http::POST::/api/devices/register']);
  });
});
