/**
 * Group HTTP-contract layer: net/http-style providers. `HandleFunc` and
 * `Handle` register on any ServeMux-like receiver (`http`, a local
 * `http.NewServeMux()`, a gorilla or chi router), with a named, method-value
 * or inline handler (#1668). The registration accepts every HTTP method unless
 * a Go 1.22 pattern (`"POST /p"`) or a gorilla `.Methods(...)` chain names
 * them, so the provider is method-agnostic (`*`) by default (#1670).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import Parser from 'tree-sitter';
import Go from 'tree-sitter-go';
import { GO_HTTP_PLUGIN } from '../../../src/core/group/extractors/http-patterns/go.js';
import { HttpRouteExtractor } from '../../../src/core/group/extractors/http-route-extractor.js';
import { findLinkedContracts, runExactMatch } from '../../../src/core/group/matching.js';
import type { RepoHandle, StoredContract } from '../../../src/core/group/types.js';
import { ParseTimeoutError } from '../../../src/core/tree-sitter/safe-parse.js';

const parser = new Parser();

function providers(body: string, fileRel = 'routes.go') {
  parser.setLanguage(Go);
  const src = `package main

import (
\t"net/http"

\t"github.com/go-chi/chi/v5"
\t"github.com/gorilla/mux"
\ttele "gopkg.in/telebot.v3"
)

func routes(api *API, r *mux.Router, s *Server) {
${body}
}
`;
  return GO_HTTP_PLUGIN.scan(parser.parse(src), undefined, fileRel)
    .filter((d) => d.role === 'provider')
    .map(({ method, path: p, name }) => ({ method, path: p, name }));
}

function goProgramFiles(imports: readonly string[]) {
  return `package main
import (
  ${imports.map((name) => `_ "example.com/app/${name}"`).join('\n  ')}
)
func main() {}`;
}

describe('Go net/http providers', () => {
  it.each([
    {
      shape: 'package-level http.HandleFunc',
      body: '\thttp.HandleFunc("/api/users", listUsers)',
      expected: [{ method: '*', path: '/api/users', name: 'listUsers' }],
    },
    {
      shape: 'a local ServeMux',
      body: '\tm := http.NewServeMux()\n\tm.HandleFunc("/api/health", health)',
      expected: [{ method: '*', path: '/api/health', name: 'health' }],
    },
    {
      shape: 'a method-value handler',
      body: '\tm := http.NewServeMux()\n\tm.HandleFunc("/api/users", api.ListUsers)',
      expected: [{ method: '*', path: '/api/users', name: 'ListUsers' }],
    },
    {
      shape: 'Handle with an http.Handler value',
      body: '\thttp.Handle("/api/items", itemsHandler)',
      expected: [{ method: '*', path: '/api/items', name: 'itemsHandler' }],
    },
    {
      shape: 'an inline handler',
      body: '\thttp.HandleFunc("/api/inline", func(w http.ResponseWriter, r *http.Request) {})',
      expected: [{ method: '*', path: '/api/inline', name: null }],
    },
    {
      shape: 'a raw string path',
      body: '\thttp.HandleFunc(`/api/raw`, raw)',
      expected: [{ method: '*', path: '/api/raw', name: 'raw' }],
    },
    {
      shape: 'a Go 1.22 method pattern',
      body: '\thttp.HandleFunc("POST /api/users", createUser)',
      expected: [{ method: 'POST', path: '/api/users', name: 'createUser' }],
    },
    {
      shape: 'a Go 1.22 method and host pattern',
      body: '\thttp.HandleFunc("GET example.com/api/items/{id}", getItem)',
      expected: [{ method: 'GET', path: '/api/items/{id}', name: 'getItem' }],
    },
    {
      shape: 'a Go 1.22 exact-match anchor',
      body: '\thttp.HandleFunc("/api/exact/{$}", exact)',
      expected: [{ method: '*', path: '/api/exact/', name: 'exact' }],
    },
    {
      shape: 'a gorilla Methods chain',
      body: '\tr.HandleFunc("/api/orders", api.Order).Methods("POST", http.MethodPut)',
      expected: [
        { method: 'POST', path: '/api/orders', name: 'Order' },
        { method: 'PUT', path: '/api/orders', name: 'Order' },
      ],
    },
    {
      shape: 'a gorilla route without Methods',
      body: '\tr.Handle("/api/any", anyHandler).Name("any")',
      expected: [{ method: '*', path: '/api/any', name: 'anyHandler' }],
    },
    {
      shape: 'an http.HandlerFunc conversion',
      body: '\thttp.Handle("/api/conv", http.HandlerFunc(conv))',
      expected: [{ method: '*', path: '/api/conv', name: 'conv' }],
    },
    {
      shape: 'a hyphenated method token',
      body: '\thttp.HandleFunc("M-SEARCH /discover", discover)',
      expected: [{ method: 'M-SEARCH', path: '/discover', name: 'discover' }],
    },
    {
      shape: 'a HEAD-only pattern, kept apart from GET consumers',
      body: '\thttp.HandleFunc("HEAD /api/ping", ping)\n\tr.HandleFunc("/api/both", both).Methods("GET", "HEAD", "GET")',
      expected: [
        { method: 'HEAD', path: '/api/ping', name: 'ping' },
        { method: 'GET', path: '/api/both', name: 'both' },
        { method: 'HEAD', path: '/api/both', name: 'both' },
      ],
    },
    {
      shape: 'a router parameter mounted under a stripped prefix',
      body: '}\n\nfunc serve(root, sub *http.ServeMux) {\n\tsub.HandleFunc("/users", users)\n\troot.Handle("/api/", http.StripPrefix("/api", sub))',
      expected: [],
    },
    {
      shape: 'a gorilla Methods chain after other route matchers',
      body: '\tr.HandleFunc("/api/hosted", hosted).Host("api.example.com").Methods("POST")',
      expected: [{ method: 'POST', path: '/api/hosted', name: 'hosted' }],
    },
    {
      shape: 'a gorilla PathPrefix subrouter',
      body: '\tv1 := r.PathPrefix("/api").Subrouter()\n\tv1.HandleFunc("/users", users).Methods("GET")',
      expected: [{ method: 'GET', path: '/api/users', name: 'users' }],
    },
    {
      shape: 'a chi Route callback',
      body: '\tc := chi.NewRouter()\n\tc.Route("/api", func(r chi.Router) {\n\t\tr.HandleFunc("/users", users)\n\t})',
      expected: [{ method: '*', path: '/api/users', name: 'users' }],
    },
    {
      shape: 'a router mounted under a stripped prefix',
      body: '\tsub := http.NewServeMux()\n\tsub.HandleFunc("/users", users)\n\thttp.Handle("/api/", http.StripPrefix("/api", sub))',
      expected: [],
    },
    {
      shape: 'a chi router mounted from a builder',
      body: '\tc := chi.NewRouter()\n\tc.Mount("/api", apiRouter())\n}\n\nfunc apiRouter() chi.Router {\n\tsub := chi.NewRouter()\n\tsub.HandleFunc("/users", users)\n\treturn sub',
      expected: [],
    },
    {
      shape: 'a telebot handler with a slash command',
      body: '\tb, _ := tele.NewBot(tele.Settings{})\n\tb.Handle("/start", onStart)',
      expected: [],
    },
    {
      shape: 'a struct-field router whose mounts are unknown',
      body: '\ts.router.HandleFunc("/api/field", s.field)',
      expected: [],
    },
    {
      shape: 'a gorilla path without a leading slash',
      body: '\tr.HandleFunc("api/users", users)',
      expected: [],
    },
    {
      shape: 'a pattern whose first token is not a method',
      body: '\thttp.HandleFunc("/search /results", search)',
      expected: [],
    },
    {
      shape: 'a non-path first argument',
      body: '\tbus.Handle("user.created", onCreated)',
      expected: [],
    },
    {
      shape: 'a computed path',
      body: '\thttp.HandleFunc(prefix+"/x", handler)',
      expected: [],
    },
    {
      shape: 'a handler that is not a function value',
      body: '\thttp.Handle("/static/", http.StripPrefix("/static/", files))',
      expected: [],
    },
  ])('reads $shape', ({ body, expected }) => {
    expect(providers(body)).toEqual(expected);
  });

  it('skips httptest mock routers in _test.go files', () => {
    const body = '\tm := http.NewServeMux()\n\tm.HandleFunc("/api/users", users)';
    expect([providers(body, 'client_test.go'), providers(body, 'client.go')]).toEqual([
      [],
      [{ method: '*', path: '/api/users', name: 'users' }],
    ]);
  });
});

describe('Go net/http provider ↔ fetch() consumer pairing', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-go-nethttp-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const repoHandle = (repoPath: string, id: string): RepoHandle => ({
    id,
    path: id,
    repoPath,
    storagePath: path.join(repoPath, '.gitnexus'),
  });

  it('matches HEAD to ServeMux GET only in the absence of an explicit HEAD route', async () => {
    const extractor = new HttpRouteExtractor();
    async function scan(repo: string, source: string): Promise<StoredContract[]> {
      const dir = path.join(tmpDir, repo);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'main.go'), source);
      const contracts = await extractor.extract(null, dir, repoHandle(dir, repo));
      return contracts.map((contract) => ({ ...contract, repo }));
    }
    const providers = await scan(
      'backend',
      `package main
import (
  "net/http"
  "github.com/gorilla/mux"
)
func routes() {
  m := http.NewServeMux()
  m.HandleFunc("GET /items", items)
  m.HandleFunc("GET /users", users)
  m.HandleFunc("HEAD /users", usersHead)
  m.HandleFunc("GET /shared", shared)
  m.HandleFunc("HEAD /shared", shared)
  m.HandleFunc("HEAD /status", status)
  g := mux.NewRouter()
  g.HandleFunc("/orders", orders).Methods("GET")
}
`,
    );
    const clients = await scan(
      'client',
      `package main
import "net/http"
func send() {
  http.NewRequest(http.MethodHead, "/items", nil)
  http.Head("/users")
  http.Head("/shared")
  http.Get("/status")
  http.NewRequest("HEAD", "/orders", nil)
}
`,
    );
    const all = [...providers, ...clients];
    const { matched } = runExactMatch(all);
    expect(matched.map((link) => [link.contractId, link.to.symbolRef.name]).sort()).toEqual([
      ['http::HEAD::/items', 'items'],
      ['http::HEAD::/shared', 'shared'],
      ['http::HEAD::/users', 'usersHead'],
    ]);
    const linked = findLinkedContracts(all, matched);
    expect(
      providers
        .filter((p) => linked.has(p))
        .map((p) => p.symbolName)
        .sort(),
    ).toEqual(['items', 'shared', 'usersHead']);
  });

  it.each([true, false])(
    'keeps HEAD on its own provider when ServeMux comes first=%s',
    async (first) => {
      const lines = [
        'm.HandleFunc("GET /items", serveMuxOnly)',
        'g.HandleFunc("/items", gorillaOnly).Methods("GET")',
      ];
      fs.writeFileSync(
        path.join(tmpDir, 'routes.go'),
        `package main
import (
  "net/http"
  "github.com/gorilla/mux"
)
func routes() {
  m := http.NewServeMux()
  g := mux.NewRouter()
  ${(first ? lines : lines.reverse()).join('\n  ')}
}
`,
      );
      const providers = await new HttpRouteExtractor().extract(
        null,
        tmpDir,
        repoHandle(tmpDir, 'backend'),
      );
      expect(providers.filter((p) => p.meta.acceptsHead).map((p) => p.symbolName)).toEqual([
        'serveMuxOnly',
      ]);
      expect(providers.map((p) => p.symbolName).sort()).toEqual(['gorillaOnly', 'serveMuxOnly']);
    },
  );

  it.each([true, false])(
    'combines the same handler’s registrations when ServeMux comes first=%s',
    async (first) => {
      const lines = [
        'm.HandleFunc("GET /items", shared)',
        'g.HandleFunc("/items", shared).Methods("GET")',
      ];
      fs.writeFileSync(
        path.join(tmpDir, 'routes.go'),
        `package main
import ("net/http"; "github.com/gorilla/mux")
func routes() {
  m := http.NewServeMux()
  g := mux.NewRouter()
  ${(first ? lines : lines.reverse()).join('\n  ')}
}
`,
      );
      const contracts = await new HttpRouteExtractor().extract(
        null,
        tmpDir,
        repoHandle(tmpDir, 'backend'),
      );
      expect(contracts).toMatchObject([{ symbolName: 'shared', meta: { acceptsHead: true } }]);
    },
  );

  it('limits explicit HEAD precedence to the declaring router and retains independent handlers', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'routes.go'),
      `package main
import ("net/http"; "github.com/gorilla/mux")
func routes() {
  m := http.NewServeMux()
  m.HandleFunc("GET /items", list)
  m.HandleFunc("GET /items2", list2)
  other := http.NewServeMux()
  other.HandleFunc("GET /items", overridden)
  other.HandleFunc("HEAD /items", status)
  g := mux.NewRouter()
  g.HandleFunc("/items2", status2).Methods("HEAD")
  http.Head("/items")
  http.Head("/items2")
}
`,
    );
    fs.writeFileSync(
      path.join(tmpDir, 'separate.go'),
      'package main\nimport "net/http"\nfunc separate(){ http.HandleFunc("GET /items", separateList) }\n',
    );
    const contracts = await new HttpRouteExtractor().extract(
      null,
      tmpDir,
      repoHandle(tmpDir, 'backend'),
    );
    const all = contracts.map((c) => ({
      ...c,
      repo: c.role === 'provider' ? 'backend' : 'client',
    }));
    const { matched } = runExactMatch(all);
    const linked = findLinkedContracts(all, matched);
    const expected = ['list', 'list2', 'separateList', 'status', 'status2'];
    expect(matched.map((l) => l.to.symbolRef.name).sort()).toEqual(expected);
    expect(
      all
        .filter((c) => c.role === 'provider' && linked.has(c))
        .map((c) => c.symbolName)
        .sort(),
    ).toEqual(expected);
  });

  it('does not copy HEAD support to ambiguous graph handlers with the same name', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'main.go'),
      `package main
import ("net/http"; "github.com/gorilla/mux")
func routes() {
  m := http.NewServeMux()
  m.HandleFunc("GET /items", a.List)
  g := mux.NewRouter()
  g.HandleFunc("/items", b.List).Methods("GET")
}
`,
    );
    const ids = ['a.List', 'b.List'];
    const contracts = await new HttpRouteExtractor().extract(
      async (query) => {
        if (query.includes('HANDLES_ROUTE'))
          return ids.map((handlerSymbolId) => ({
            filePath: 'main.go',
            routePath: '/items',
            routeMethod: 'GET',
            handlerSymbolId,
          }));
        if (query.includes('FETCHES')) return [];
        return ids.map((uid) => ({
          uid,
          filePath: 'main.go',
          name: 'List',
          startLine: 10,
          endLine: 11,
          labels: ['Method'],
        }));
      },
      tmpDir,
      repoHandle(tmpDir, 'backend'),
    );
    expect(
      contracts
        .filter((c) => c.symbolUid)
        .map((c) => c.symbolUid)
        .sort(),
    ).toEqual(ids);
    expect(contracts.filter((c) => c.meta.acceptsHead).map((c) => c.symbolUid)).toEqual(['']);
  });

  it.each([
    ['same mux', 'registerGET(m); registerHEAD(1, m)', ['status']],
    [
      'the default mux',
      'registerGET(http.DefaultServeMux); registerHEAD(1, http.DefaultServeMux)',
      ['status'],
    ],
    [
      'a local alias of the default mux',
      'd := http.DefaultServeMux; registerGET(d); registerHEAD(1, http.DefaultServeMux)',
      ['status'],
    ],
    [
      'a local object shadowing the package',
      'registerGET(http.DefaultServeMux); { http := local; registerHEAD(1, http.DefaultServeMux) }',
      ['list', 'status'],
    ],
    ['different muxes', 'registerGET(m); registerHEAD(1, n)', ['list', 'status']],
    [
      'different arguments',
      'registerGET(m); registerGET(n); registerHEAD(1, m)',
      ['list', 'status'],
    ],
    [
      'shadowed helper',
      'registerGET(m); registerHEAD := func(int, *http.ServeMux) {}; registerHEAD(1, m)',
      ['list', 'status'],
    ],
  ] as const)('matches ServeMux registrations in helpers with %s', async (_, calls, expected) => {
    fs.writeFileSync(
      path.join(tmpDir, 'routes.go'),
      `package main
import "net/http"
func registerGET(r *http.ServeMux) { r.HandleFunc("GET /items", list) }
func registerHEAD(_ int, r *http.ServeMux) { r.HandleFunc("HEAD /items", status) }
func routes() {
  m := http.NewServeMux()
  n := http.NewServeMux()
  _, _ = m, n
  ${calls}
  http.Head("/items")
}
`,
    );
    const contracts = await new HttpRouteExtractor().extract(
      null,
      tmpDir,
      repoHandle(tmpDir, 'backend'),
    );
    const all = contracts.map((c) => ({
      ...c,
      repo: c.role === 'provider' ? 'backend' : 'client',
    }));
    expect(
      runExactMatch(all)
        .matched.map((l) => l.to.symbolRef.name)
        .sort(),
    ).toEqual(expected);
  });

  async function goHeadHandlers(files: Record<string, string>) {
    for (const [name, source] of Object.entries(files)) {
      const file = path.join(tmpDir, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, source);
    }
    const contracts = await new HttpRouteExtractor().extract(
      null,
      tmpDir,
      repoHandle(tmpDir, 'backend'),
    );
    const all = contracts.map((c) => ({
      ...c,
      repo: c.role === 'provider' ? 'backend' : 'client',
    }));
    const { matched } = runExactMatch(all);
    return matched.map((link) => link.to.symbolRef.name).sort();
  }

  it.each([
    ['declarations', 'import "net/http"\nvar skipped func(*http.ServeMux) = registerHead'],
    ['aliases', 'var skipped = registerHead'],
    ['calls', 'func skipped() { _ = registerHead }'],
  ])('retains sibling ServeMux bindings when parsing %s times out', async (_, body) => {
    const files: Record<string, string> = {
      'main.go': `package main
import "net/http"
func main() {
  m := http.NewServeMux()
  m.HandleFunc("GET /items", list)
  registerHead(m)
}`,
      'head.go': `package main
import "net/http"
func registerHead(m *http.ServeMux) { m.HandleFunc("HEAD /items", status) }`,
      'slow.go': 'package main\n' + body,
    };
    let timeouts = 0;
    const context = await GO_HTTP_PLUGIN.prepareRepo?.({
      repoPath: tmpDir,
      files: Object.keys(files),
      readFile: (file) => files[file],
      parser,
      parseSource(p, source) {
        if (source === files['slow.go']) {
          timeouts++;
          throw new ParseTimeoutError(1, 'slow.go');
        }
        return p.parse(source);
      },
    });
    const ids = ['main.go', 'head.go'].flatMap((file) =>
      GO_HTTP_PLUGIN.scan(parser.parse(files[file]), context, file).map((route) => route.routerId),
    );
    expect(timeouts).toBe(1);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBeDefined();
    expect(ids[1]).toBe(ids[0]);
  });

  it.each([
    ['cmd/a/head.go', ['status']],
    ['cmd/b/main.go', ['list', 'status']],
  ] as const)(
    'scopes default ServeMux registrations to the Go package containing %s',
    async (file, expected) => {
      expect(
        await goHeadHandlers({
          'cmd/a/main.go': `package main
import "net/http"
func main() {
  http.HandleFunc("GET /items", list)
  http.Head("/items")
}`,
          [file]: `package main
import h "net/http"
func init() { h.HandleFunc("HEAD /items", status) }`,
        }),
      ).toEqual(expected);
    },
  );

  it.each([
    ['one executable imports both packages', ['get', 'head'], [], ['status']],
    ['imports are transitive', ['routes'], [], ['status']],
    ['both executables import both packages', ['routes'], ['get', 'head'], ['status']],
    ['executables import different packages', ['get'], ['head'], ['list', 'status']],
    ['only one executable imports HEAD', ['routes'], ['get'], ['list', 'status']],
    ['only one executable imports GET', ['routes'], ['head'], ['status']],
    ['the other package is unreferenced', ['get'], [], ['list', 'status']],
  ] as const)('matches default muxes when %s', async (_, first, second, expected) => {
    expect(
      await goHeadHandlers({
        'go.mod': 'module example.com/app\n',
        'cmd/a/main.go': goProgramFiles(first),
        'cmd/a/main_test.go': 'package main\nimport _ "example.com/app/head"',
        ...(second.length ? { 'cmd/b/main.go': goProgramFiles(second) } : {}),
        'routes/all.go': `package routes
import _ "example.com/app/get"
import _ "example.com/app/head"`,
        'get/handler.go': `package get
import "net/http"
func init() { http.HandleFunc("GET /items", list) }`,
        'head/handler.go': `package head
import h "net/http"
func init() { h.DefaultServeMux.HandleFunc("HEAD /items", status) }`,
        'client.go': `package client
import "net/http"
func send() { http.Head("/items") }`,
      }),
    ).toEqual(expected);
  });

  it.each([
    ['example.com/service/api', 'module "example.com/service" // nested module', ['status']],
    [
      'example.com/root/app/api',
      'module "example.com/service" // nested module',
      ['list', 'status'],
    ],
    ['example.com/service/api', 'module example.com/service//comment', ['status']],
    ['example.com/root/app/api', 'go 1.23', ['list', 'status']],
  ] as const)('uses the nearest module for %s with %s', async (path, manifest, expected) => {
    expect(
      await goHeadHandlers({
        'go.mod': 'module example.com/root\n',
        'app/go.mod': manifest + '\r\n',
        'app/main.go': `package main
import "net/http"
import routes "${path}"
func main() { http.HandleFunc("GET /items", list); routes.Register(); http.Head("/items") }`,
        'app/api/init.go': `package api
import "net/http"
func Register() { registerHead(http.DefaultServeMux) }`,
        'app/api/head.go': `package api
import "net/http"
func registerHead(m *http.ServeMux) { m.HandleFunc("HEAD /items", status) }`,
      }),
    ).toEqual(expected);
  });

  it.each([
    [
      'a direct default argument',
      'http.HandleFunc("GET /items", list); registerHead(http.DefaultServeMux)',
      ['status'],
    ],
    [
      'a local default alias',
      'm := http.DefaultServeMux; http.HandleFunc("GET /items", list); registerHead(m)',
      ['status'],
    ],
    [
      'the same local mux',
      'm := http.NewServeMux(); m.HandleFunc("GET /items", list); registerHead(m)',
      ['status'],
    ],
    [
      'a second local name',
      'm := http.NewServeMux(); alias := m; m.HandleFunc("GET /items", list); registerHead(alias)',
      ['status'],
    ],
    [
      'an alias of the registration function',
      'http.HandleFunc("GET /items", list); install := registerHead; install(http.DefaultServeMux)',
      ['status'],
    ],
    [
      'a forwarded parameter',
      'm := http.NewServeMux(); m.HandleFunc("GET /items", list); forward(m)',
      ['status'],
    ],
    [
      'different muxes',
      'm := http.NewServeMux(); m.HandleFunc("GET /items", list); registerHead(http.DefaultServeMux)',
      ['list', 'status'],
    ],
    [
      'a shadowed helper',
      'http.HandleFunc("GET /items", list); registerHead := func(*http.ServeMux) {}; registerHead(http.DefaultServeMux)',
      ['list', 'status'],
    ],
  ] as const)(
    'resolves ServeMux calls across sibling files with %s',
    async (_, routes, expected) => {
      expect(
        await goHeadHandlers({
          'cmd/app/main.go': `package main
import "net/http"
func main() { ${routes}; http.Head("/items") }`,
          'cmd/app/head.go': `package main
import h "net/http"
func registerHead(m *h.ServeMux) { m.HandleFunc("HEAD /items", status) }`,
          ...(routes.includes('forward(') && {
            'cmd/app/forward.go': `package main
import h "net/http"
func forward(r *h.ServeMux) { registerHead(r) }`,
          }),
          'cmd/app/head_test.go': `package main
import "net/http"
func testRoutes() { registerHead(http.NewServeMux()) }`,
          'cmd/other/main.go': `package main
import "net/http"
func main() { registerHead(http.NewServeMux()) }
func registerHead(m *http.ServeMux) {}`,
        }),
      ).toEqual(expected);
    },
  );

  it.each([
    ['the declared package name', '"example.com/app/api"', 'routes.RegisterHead(m)', ['status']],
    ['an import alias', 'r "example.com/app/api"', 'r.RegisterHead(m)', ['status']],
    [
      'a local function alias',
      '"example.com/app/api"',
      'install := routes.RegisterHead; install(m)',
      ['status'],
    ],
    [
      'another mux',
      '"example.com/app/api"',
      'routes.RegisterHead(http.NewServeMux())',
      ['list', 'status'],
    ],
    [
      'ambiguous arguments',
      '"example.com/app/api"',
      'routes.RegisterHead(m); routes.RegisterHead(http.NewServeMux())',
      ['list', 'status'],
    ],
    [
      'a shadowed package name',
      '"example.com/app/api"',
      '_ = routes.RegisterHead; routes := local; routes.RegisterHead(m)',
      ['list', 'status'],
    ],
    [
      'an external package',
      'routes "example.org/api"',
      'routes.RegisterHead(m)',
      ['list', 'status'],
    ],
  ] as const)('resolves imported ServeMux helpers with %s', async (_, spec, invoke, expected) => {
    expect(
      await goHeadHandlers({
        'go.mod': 'module example.com/app\n',
        'cmd/main.go': `package main
import "net/http"
import ${spec}
func main() {
  m := http.NewServeMux()
  m.HandleFunc("GET /items", list)
  ${invoke}
  http.Head("/items")
}`,
        'api/head.go': `package routes
import "net/http"
func RegisterHead(m *http.ServeMux) { m.HandleFunc("HEAD /items", status) }`,
      }),
    ).toEqual(expected);
  });

  it.each([
    ['_', '', ['second', 'status']],
    ['r', 'r.RegisterHead(http.DefaultServeMux)', ['status']],
  ] as const)('scopes default mux calls for import %s', async (alias, call, expected) => {
    expect(
      await goHeadHandlers({
        'go.mod': 'module example.com/app\n',
        'cmd/first/main.go': `package main
import "net/http"
import "example.com/app/routes"
func main() {
  http.HandleFunc("GET /items", first)
  routes.RegisterHead(http.DefaultServeMux)
  http.Head("/items")
}`,
        'cmd/second/main.go': `package main
import "net/http"
import ${alias} "example.com/app/routes"
func main() { http.HandleFunc("GET /items", second); ${call} }`,
        'routes/head.go': `package routes
import "net/http"
func RegisterHead(m *http.ServeMux) { m.HandleFunc("HEAD /items", status) }`,
      }),
    ).toEqual(expected);
  });

  it.each([
    ['install(m)', ['status']],
    ['alias := m; registerHead(m); install(alias)', ['status']],
    ['n := http.NewServeMux(); registerHead(n); install(m)', ['status']],
    ['install := func(*http.ServeMux) {}; install(m)', ['list', 'status']],
    ['install(m); registerHead(unknown())', ['list', 'status']],
    ['install(m); registerHead(http.NewServeMux())', ['list', 'status']],
  ] as const)('resolves a package-level ServeMux helper alias in %s', async (calls, expected) => {
    expect(
      await goHeadHandlers({
        'main.go': `package main
import "net/http"
func main() {
  m := http.NewServeMux()
  m.HandleFunc("GET /items", list)
  ${calls}
  http.Head("/items")
}`,
        'alias.go': 'package main\nvar install = registerHead',
        'head.go': `package main
import "net/http"
func registerHead(m *http.ServeMux) { m.HandleFunc("HEAD /items", status) }`,
      }),
    ).toEqual(expected);
  });

  it.each([
    ['install(m)', ['status'], {}],
    ['install(m)', ['status'], { 'go.mod': 'module example.com/app\n', 'pkg/x.go': 'package pkg' }],
    ['install := func(*http.ServeMux) {}; install(m)', ['list', 'status'], {}],
    ['install = func(*http.ServeMux) {}; install(m)', ['list', 'status'], {}],
  ] as const)(
    'resolves a single-file ServeMux helper alias in %s (#%#)',
    async (calls, expected, extra) => {
      expect(
        await goHeadHandlers({
          ...extra,
          'main.go': `package main
import "net/http"
func main() {
  m := http.NewServeMux()
  m.HandleFunc("GET /items", list)
  ${calls}
  http.Head("/items")
}
var install = registerHead
func registerHead(m *http.ServeMux) { m.HandleFunc("HEAD /items", status) }`,
        }),
      ).toEqual(expected);
    },
  );

  it('ignores a package helper alias reassigned by a sibling file', async () => {
    expect(
      await goHeadHandlers({
        'main.go': `package main
import "net/http"
func main() {
  m := http.NewServeMux()
  m.HandleFunc("GET /items", list)
  install(m)
  http.Head("/items")
}`,
        'alias.go': 'package main\nvar install = registerHead',
        'init.go':
          'package main\nimport "net/http"\nfunc init() { install = func(*http.ServeMux) {} }',
        'head.go': `package main
import "net/http"
func registerHead(m *http.ServeMux) { m.HandleFunc("HEAD /items", status) }`,
      }),
    ).toEqual(['list', 'status']);
  });

  it('keeps a GET fallback when a sibling file passes a different mux to the same helper', async () => {
    expect(
      await goHeadHandlers({
        'main.go': `package main
import "net/http"
func main() {
  http.HandleFunc("HEAD /items", status)
  registerGet(http.DefaultServeMux)
  http.Head("/items")
}
func registerGet(m *http.ServeMux) { m.HandleFunc("GET /items", listOther) }`,
        'other.go': `package main
import "net/http"
func init() { registerGet(http.NewServeMux()) }`,
      }),
    ).toEqual(['listOther', 'status']);
  });

  it.each([
    ['/items', '/items/{$}', '/items', ['list', 'status']],
    ['/items/{$}', '/items', '/items/', ['list', 'status']],
    ['/items/{$}', '/items/{$}', '/items/', ['status']],
    ['/items/{itemId}', '/items/{id}', '/items/{itemId}', ['status']],
  ] as const)(
    'scopes ServeMux HEAD precedence for GET %s and HEAD %s',
    async (get, head, path, expected) => {
      expect(
        await goHeadHandlers({
          'main.go': `package main
import "net/http"
func main() {
  m := http.NewServeMux()
  m.HandleFunc("GET ${get}", list)
  m.HandleFunc("HEAD ${head}", status)
  http.Head("${path}")
}`,
        }),
      ).toEqual(expected);
    },
  );

  it('keeps the generic GET fallback when HEAD only serves one host', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'routes.go'),
      `package main
import "net/http"
func routes() {
  m := http.NewServeMux()
  m.HandleFunc("GET /items", list)
  m.HandleFunc("HEAD example.com/items", status)
  m.HandleFunc("GET example.com/users", users)
  m.HandleFunc("HEAD example.com/users", usersHead)
  http.Head("/items")
  http.Head("/users")
}
`,
    );
    const contracts = await new HttpRouteExtractor().extract(
      null,
      tmpDir,
      repoHandle(tmpDir, 'backend'),
    );
    const all = contracts.map((c) => ({
      ...c,
      repo: c.role === 'provider' ? 'backend' : 'client',
    }));
    const { matched } = runExactMatch(all);
    expect(matched.map((l) => l.to.symbolRef.name).sort()).toEqual(['list', 'status', 'usersHead']);
  });

  it('keeps muxes declared in a grouped parameter list distinct', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'routes.go'),
      `package main
import "net/http"
func routes(a, b *http.ServeMux) {
  a.HandleFunc("GET /items", list)
  b.HandleFunc("HEAD /items", status)
  http.Head("/items")
}
`,
    );
    const contracts = await new HttpRouteExtractor().extract(
      null,
      tmpDir,
      repoHandle(tmpDir, 'backend'),
    );
    const all = contracts.map((c) => ({
      ...c,
      repo: c.role === 'provider' ? 'backend' : 'client',
    }));
    expect(
      runExactMatch(all)
        .matched.map((l) => l.to.symbolRef.name)
        .sort(),
    ).toEqual(['list', 'status']);
  });

  it('preserves implicit HEAD support when a graph route supplies the handler', async () => {
    fs.writeFileSync(
      path.join(tmpDir, 'main.go'),
      'package main\nimport "net/http"\nfunc routes() { http.HandleFunc("GET /items", items) }\n',
    );
    const contracts = await new HttpRouteExtractor().extract(
      async (query) =>
        query.includes('HANDLES_ROUTE')
          ? [
              {
                filePath: 'main.go',
                routePath: '/items',
                routeMethod: 'GET',
                handlerSymbolId: 'items-id',
              },
            ]
          : [],
      tmpDir,
      repoHandle(tmpDir, 'backend'),
    );
    expect(contracts).toMatchObject([
      { contractId: 'http::GET::/items', symbolUid: 'items-id', meta: { acceptsHead: true } },
    ]);
  });

  it('adds HEAD metadata to the matching graph handler across services', async () => {
    const routes = ['orders', 'catalog'].map((name) => ({
      filePath: name + '.go',
      routePath: '/items',
      routeMethod: 'GET',
      handlerSymbolId: name,
    }));
    fs.writeFileSync(
      path.join(tmpDir, 'orders.go'),
      'package main\nimport "net/http"\nfunc setup() { http.HandleFunc("GET /items", orders) }\n',
    );
    const contracts = await new HttpRouteExtractor().extract(
      async (query) => (query.includes('HANDLES_ROUTE') ? routes : []),
      tmpDir,
      repoHandle(tmpDir, 'backend'),
    );
    expect(contracts).toHaveLength(2);
    expect(contracts.filter((c) => c.meta.acceptsHead).map((c) => c.symbolUid)).toEqual(['orders']);
  });

  it('links consumers of every verb to a method-agnostic ServeMux route', async () => {
    const backend = path.join(tmpDir, 'backend');
    const web = path.join(tmpDir, 'web');
    fs.mkdirSync(backend, { recursive: true });
    fs.mkdirSync(web, { recursive: true });
    fs.writeFileSync(
      path.join(backend, 'server.go'),
      `package main

import "net/http"

func users(w http.ResponseWriter, r *http.Request) {}

func main() {
\tmux := http.NewServeMux()
\tmux.HandleFunc("/api/users", users)
}
`,
    );
    fs.writeFileSync(
      path.join(web, 'client.ts'),
      `export const listUsers = () => fetch('/api/users');
export const createUser = (body: string) => fetch('/api/users', { method: 'POST', body });
`,
    );

    const extractor = new HttpRouteExtractor();
    const contracts: StoredContract[] = [
      ...(await extractor.extract(null, backend, repoHandle(backend, 'backend'))).map((c) => ({
        ...c,
        repo: 'backend',
      })),
      ...(await extractor.extract(null, web, repoHandle(web, 'web'))).map((c) => ({
        ...c,
        repo: 'web',
      })),
    ];

    const { matched } = runExactMatch(contracts);
    expect(
      matched
        .map((l) => ({ consumer: l.from.repo, provider: l.to.repo, contractId: l.contractId }))
        .sort((a, b) => a.contractId.localeCompare(b.contractId)),
    ).toEqual([
      { consumer: 'web', provider: 'backend', contractId: 'http::GET::/api/users' },
      { consumer: 'web', provider: 'backend', contractId: 'http::POST::/api/users' },
    ]);
  });
});
