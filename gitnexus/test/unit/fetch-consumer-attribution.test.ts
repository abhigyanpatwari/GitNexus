/**
 * The FETCHES edge is file-level; its reason names the callables whose spans
 * contain the request sites, one `|via:<id>` field each, so `api_impact` can
 * follow their CALLS edges one level up (#3644). The containment rule is the
 * R3-6 sink rule: innermost span wins, lines 0-based on both sides.
 */
import { describe, it, expect } from 'vitest';
import type { NodeLabel } from 'gitnexus-shared';
import { createKnowledgeGraph } from '../../src/core/graph/graph.js';
import { compareCodeUnits } from '../../src/lib/utils.js';
import type { KnowledgeGraph } from '../../src/core/graph/types.js';
import {
  matchFetchRouteKeys,
  processNextjsFetchRoutes,
} from '../../src/core/ingestion/call-processor.js';
import { linkMiniProgramCalls } from '../../src/core/ingestion/languages/typescript/mini-program.js';
import type { ExtractedFetchCall } from '../../src/core/ingestion/workers/parse-worker.js';

const FILE = 'src/client.ts';
const REPOS = new Map([['/api/repos', ['GET /api/repos']]]);

it('joins zero-based app methods and stops at the root for unrelated absolute paths', () => {
  const graph = createKnowledgeGraph();
  addCallable(graph, 'Method:app:refresh', 0, 0, 'Method', '/project/app.js');
  addCallable(graph, 'Method:page:onLoad', 1, 1, 'Method', '/project/pages/list.js');
  const calls = [{ name: 'refresh', line: 1 }];
  linkMiniProgramCalls(graph, [
    {
      filePath: '/project/app.js',
      facts: { mini: { appMethods: [{ name: 'refresh', line: 0 }], calls: [] } },
    },
    { filePath: '/project/pages/list.js', facts: { mini: { appMethods: [], calls } } },
    { filePath: '/elsewhere/page.js', facts: { mini: { appMethods: [], calls } } },
  ]);
  expect([...graph.iterRelationshipsByType('CALLS')]).toMatchObject([
    { sourceId: 'Method:page:onLoad', targetId: 'Method:app:refresh' },
  ]);
});

function addCallable(
  graph: KnowledgeGraph,
  id: string,
  startLine: number,
  endLine: number,
  label: NodeLabel = 'Function',
  filePath = FILE,
): void {
  graph.addNode({
    id,
    label,
    properties: { name: id.split(':').pop() ?? id, filePath, startLine, endLine },
  });
}

const site = (
  lineNumber: number,
  filePath = FILE,
  fetchURL = '/api/repos',
): ExtractedFetchCall => ({
  filePath,
  fetchURL,
  lineNumber,
});

const reasons = (graph: KnowledgeGraph): string[] =>
  [...graph.iterRelationshipsByType('FETCHES')].map((r) => r.reason);

describe('FETCHES consumer attribution (#3644)', () => {
  it.each([
    ['/users/alice', '/users/{id}'],
    ['/orders', '/orders/:id?'],
  ])('records the method and owner when %s reaches a differently spelled route', (url, route) => {
    const graph = createKnowledgeGraph();
    const owner = 'Function:src/client.ts:create';
    addCallable(graph, owner, 2, 6);
    processNextjsFetchRoutes(
      graph,
      [{ ...site(3, FILE, url), httpMethod: 'POST', requestSite: '4:9' }],
      new Map([[route, ['POST ' + route]]]),
    );
    expect(reasons(graph)).toEqual([`fetch-url-match|via:${owner}|site:4:9:POST:${owner}`]);
  });

  it.each([
    ['HEAD', 'GET'],
    ['HEAD', 'HEAD'],
    ['OPTIONS', 'OPTIONS'],
  ])('keeps the client method %s and caller on an exact %s path', (method, handler) => {
    const graph = createKnowledgeGraph();
    const owner = 'Function:src/client.ts:check';
    addCallable(graph, owner, 2, 6);
    processNextjsFetchRoutes(
      graph,
      [{ ...site(3, FILE, '/items'), httpMethod: method, requestSite: '4:9' }],
      new Map([['/items', [handler + ' /items']]]),
      undefined,
      undefined,
      new Set(['GET /items']),
    );
    expect(reasons(graph)).toEqual([`fetch-url-match|via:${owner}|site:4:9:${method}:${owner}`]);
  });

  it('uses the request method for both ordinary and mounted routes', () => {
    const get = 'GET /api/repos';
    const post = 'POST /api/repos';
    const routes = new Map([['/api/repos', [get, post]]]);
    const request = { ...site(3), httpMethod: 'GET' };
    const graph = createKnowledgeGraph();
    processNextjsFetchRoutes(graph, [request], routes);
    expect([...graph.iterRelationshipsByType('FETCHES')].map((edge) => edge.targetId)).toEqual([
      'Route:' + get,
    ]);
    const mounted = createKnowledgeGraph();
    processNextjsFetchRoutes(mounted, [request], routes, undefined, {
      urls: routes,
      methods: new Map([
        [get, 'GET'],
        [post, 'POST'],
      ]),
      ordinary: new Set(),
    });
    expect([...mounted.iterRelationshipsByType('FETCHES')].map((edge) => edge.targetId)).toEqual([
      'Route:' + get,
    ]);
  });

  it('selects the most specific path that accepts the request method', () => {
    const graph = createKnowledgeGraph();
    const routes = new Map([
      ['/api/repos', ['GET /api/repos']],
      ['/api/[name]', ['POST /api/[name]']],
    ]);
    processNextjsFetchRoutes(graph, [{ ...site(3), httpMethod: 'POST' }], routes);

    expect([...graph.iterRelationshipsByType('FETCHES')].map((edge) => edge.targetId)).toEqual([
      'Route:POST /api/[name]',
    ]);
  });

  it('ranks a literal in a :id route: static first, above a catch-all, tied with [id]', () => {
    const graph = createKnowledgeGraph();
    const routes = new Map([
      ['/users/me', ['GET /users/me']],
      ['/users/:id', ['GET /users/:id']],
      // A catch-all path converter must not tie with a single-segment parameter.
      ['/users/{full_path:path}', ['GET /users/{full_path:path}']],
      ['/api/[...slug]', ['/api/[...slug]']],
      ['/api/users/:id', ['GET /api/users/:id']],
      ['/pages/[id]', ['/pages/[id]']],
      ['/pages/:id', ['GET /pages/:id']],
    ]);
    const requests = [
      ['src/user.ts', '/users/42'],
      ['src/me.ts', '/users/me'],
      ['src/api.ts', '/api/users/42'],
      ['src/page.ts', '/pages/42'],
      ['src/page-template.ts', '`/pages/${id}`'],
    ];
    processNextjsFetchRoutes(
      graph,
      requests.map(([file, url]) => site(3, file, url)),
      routes,
    );

    expect(
      [...graph.iterRelationshipsByType('FETCHES')].map((edge) => [edge.sourceId, edge.targetId]),
    ).toEqual([
      ['File:src/user.ts', 'Route:GET /users/:id'],
      ['File:src/me.ts', 'Route:GET /users/me'],
      // The route that names the path beats the catch-all.
      ['File:src/api.ts', 'Route:GET /api/users/:id'],
      // `/pages/[id]` and `/pages/:id` tie for the literal as for the template: no edge.
    ]);
  });

  it('ranks a request without the optional last param below the route it names exactly', () => {
    const graph = createKnowledgeGraph();
    const routes = new Map([
      ['/teams', ['GET /teams']],
      ['/teams/:id?', ['GET /teams/:id?']],
      ['/orders/:id?', ['GET /orders/:id?']],
    ]);
    processNextjsFetchRoutes(
      graph,
      [
        site(3, 'src/team.ts', '/teams'),
        site(3, 'src/order.ts', '/orders'),
        site(3, 'src/one.ts', '/teams/7'),
      ],
      routes,
    );

    expect(
      [...graph.iterRelationshipsByType('FETCHES')].map((edge) => [edge.sourceId, edge.targetId]),
    ).toEqual([
      ['File:src/team.ts', 'Route:GET /teams'],
      ['File:src/order.ts', 'Route:GET /orders/:id?'],
      ['File:src/one.ts', 'Route:GET /teams/:id?'],
    ]);
  });

  it('ranks static segments after an omitted parameter at their aligned positions', () => {
    const graph = createKnowledgeGraph();
    const routes = new Map([
      ['/users/:id?/posts', ['GET /users/:id?/posts']],
      ['/users/:section', ['GET /users/:section']],
      ['/teams/:id?/posts', ['GET /teams/:id?/posts']],
      ['/teams/posts', ['GET /teams/posts']],
    ]);
    processNextjsFetchRoutes(
      graph,
      [site(3, 'src/user.ts', '/users/posts'), site(3, 'src/team.ts', '/teams/posts')],
      routes,
    );
    expect([...graph.iterRelationshipsByType('FETCHES')].map((edge) => edge.targetId)).toEqual([
      'Route:GET /users/:id?/posts',
      'Route:GET /teams/posts',
    ]);
  });

  it('ranks several omissions below the exact path and above a less specific pattern', () => {
    const pattern = '/users/:id?/posts/:tab?';
    const routes = new Map([
      ['/users/:section', ['GET /users/:section']],
      [pattern, ['GET ' + pattern]],
    ]);
    expect(matchFetchRouteKeys('/users/posts', routes)).toEqual(['GET ' + pattern]);
    routes.set('/users/posts', ['GET /users/posts']);
    expect(matchFetchRouteKeys('/users/posts', routes)).toEqual(['GET /users/posts']);
  });

  it('names the callable whose span contains the request site', () => {
    const graph = createKnowledgeGraph();
    addCallable(graph, 'Function:src/client.ts:fetchRepos', 2, 6);

    processNextjsFetchRoutes(graph, [site(3)], REPOS);

    expect(reasons(graph)).toEqual(['fetch-url-match|via:Function:src/client.ts:fetchRepos']);
  });

  it('keeps one edge per file and route, naming every requesting callable in code-unit order', () => {
    const graph = createKnowledgeGraph();
    addCallable(graph, 'Function:src/client.ts:refresh', 10, 14);
    addCallable(graph, 'Function:src/client.ts:fetchRepos', 2, 6);

    // Two sites in one file for one route used to collide on the edge id, with
    // the first one winning; now they share the edge.
    processNextjsFetchRoutes(graph, [site(12), site(3)], REPOS);

    const edges = [...graph.iterRelationshipsByType('FETCHES')];
    expect(edges).toHaveLength(1);
    expect(edges[0].sourceId).toBe('File:src/client.ts');
    expect(edges[0].targetId).toBe('Route:GET /api/repos');
    // `fetches:` counts the file's matching call sites, as before.
    expect(edges[0].reason).toBe(
      'fetch-url-match|fetches:2|via:Function:src/client.ts:fetchRepos|via:Function:src/client.ts:refresh',
    );
  });

  it('counts the readings of one call once for a route they both reach', () => {
    const graph = createKnowledgeGraph();
    // The URL as written and the URL under its base path, both under the catch-all.
    const written: ExtractedFetchCall = { ...site(3, FILE, '`${API}/repos`'), site: 0 };
    const based: ExtractedFetchCall = { ...written, fetchURL: '`/api/repos`' };

    processNextjsFetchRoutes(graph, [written, based], new Map([['/[...path]', ['/[...path]']]]));

    // One edge, and no `fetches:` field: the file sent one request.
    expect(reasons(graph)).toEqual(['fetch-url-match']);
  });

  describe('a URL that two verbs share', () => {
    // GET and POST at one URL are two route keys of one URL: a request is counted by the URLs
    // its readings link, never by the verb-specific key one reading happens to list first.
    it.each([
      { label: 'one URL', routes: new Map([['/api/x', ['GET /api/x', 'POST /api/x']]]) },
      {
        label: 'one catch-all URL',
        routes: new Map([['/[...path]', ['GET /[...path]', 'POST /[...path]']]]),
      },
    ])('counts a request sent with POST once, for $label', ({ routes }) => {
      const graph = createKnowledgeGraph();
      // As written the request reaches every verb at the URL; under its base only POST.
      const written: ExtractedFetchCall = { ...site(3, FILE, '/api/x'), site: 0 };
      const based: ExtractedFetchCall = {
        ...written,
        underBase: 'API=/api',
        urlBase: { kind: 'path', path: '/api', method: 'POST' },
      };

      processNextjsFetchRoutes(graph, [written, based], routes);

      // One edge per verb, and no `fetches:` field: the file sent one request.
      expect(reasons(graph).sort(compareCodeUnits)).toEqual([
        'fetch-url-match',
        'fetch-url-match|base:API=/api',
      ]);
    });

    it('counts a request whose readings reach two URLs as two, as before', () => {
      const graph = createKnowledgeGraph();
      const written: ExtractedFetchCall = { ...site(3, FILE, '`${API}/repos`'), site: 0 };
      const based: ExtractedFetchCall = {
        ...written,
        fetchURL: '`/api/repos`',
        underBase: 'API=/api',
        urlBase: { kind: 'path', path: '/api', method: 'POST' },
      };
      const routes = new Map([
        ['/api/repos', ['GET /api/repos', 'POST /api/repos']],
        ['/repos', ['GET /repos', 'POST /repos']],
      ]);

      processNextjsFetchRoutes(graph, [written, based], routes);

      // `GET /repos` and `POST /repos` as written, `POST /api/repos` under the base.
      const edges = reasons(graph);
      expect(edges).toHaveLength(3);
      expect(edges.filter((reason) => reason.includes('|fetches:2'))).toHaveLength(3);
    });
  });

  it('counts one call for each of the two routes its readings reach', () => {
    const graph = createKnowledgeGraph();
    const written: ExtractedFetchCall = { ...site(3, FILE, '`${API}/repos`'), site: 0 };
    const based: ExtractedFetchCall = { ...written, fetchURL: '`/api/repos`' };
    const routes = new Map([
      ['/api/repos', ['GET /api/repos']],
      ['/repos', ['GET /repos']],
    ]);

    processNextjsFetchRoutes(graph, [written, based], routes);

    // The accessed keys have two candidate routes, as with two requests.
    expect(reasons(graph)).toEqual(['fetch-url-match|fetches:2', 'fetch-url-match|fetches:2']);
  });

  it.each([
    { label: 'the catch-all first', order: ['/api/[...path]', '/api/api/status'] },
    { label: 'the catch-all last', order: ['/api/api/status', '/api/[...path]'] },
  ])('counts by the routes the readings link, with $label', ({ order }) => {
    const graph = createKnowledgeGraph();
    // As written the request reaches the catch-all; under its base, the route
    // that spells the whole path. Both match the catch-all.
    const written: ExtractedFetchCall = { ...site(3, FILE, '`${API}/api/status`'), site: 0 };
    const based: ExtractedFetchCall = { ...written, fetchURL: '`/api/api/status`' };

    processNextjsFetchRoutes(graph, [written, based], new Map(order.map((url) => [url, [url]])));

    expect(reasons(graph)).toEqual(['fetch-url-match|fetches:2', 'fetch-url-match|fetches:2']);
  });

  it('counts one request when one of its readings ties and links no route', () => {
    const graph = createKnowledgeGraph();
    const written: ExtractedFetchCall = { ...site(3, FILE, '`${API}/items/${id}`'), site: 0 };
    const based: ExtractedFetchCall = { ...written, fetchURL: '`/api/items/${id}`' };
    const routes = new Map([
      // The URL as written matches both, with nothing to tell them apart.
      ['/items/a', ['GET /items/a']],
      ['/items/b', ['GET /items/b']],
      ['/api/items/[id]', ['GET /api/items/[id]']],
    ]);

    processNextjsFetchRoutes(graph, [written, based], routes);

    // One request, and one route linked: no `fetches:` field.
    expect(reasons(graph)).toEqual(['fetch-url-match']);
  });

  it('counts a request whose readings both tie once, as a call without a base', () => {
    const graph = createKnowledgeGraph();
    const written: ExtractedFetchCall = { ...site(3, FILE, '`${API}/items/${id}`'), site: 0 };
    const based: ExtractedFetchCall = { ...written, fetchURL: '`/api/items/${id}`' };
    const other = site(9);
    const routes = new Map([
      ['/items/a', ['GET /items/a']],
      ['/items/b', ['GET /items/b']],
      ['/api/items/a', ['GET /api/items/a']],
      ['/api/items/b', ['GET /api/items/b']],
      ['/api/repos', ['GET /api/repos']],
    ]);

    processNextjsFetchRoutes(graph, [written, based, other], routes);

    // The tied request and the linked one: two requests, one edge.
    expect(reasons(graph)).toEqual(['fetch-url-match|fetches:2']);
  });

  it('names on the edge the base its request was linked under', () => {
    const graph = createKnowledgeGraph();
    const written: ExtractedFetchCall = { ...site(3, FILE, '`${API}/repos`'), site: 0 };
    const based: ExtractedFetchCall = {
      ...written,
      fetchURL: '`/api/repos`',
      underBase: 'API=/api',
    };
    const other: ExtractedFetchCall = {
      ...site(9, FILE, '`/api/repos`'),
      site: 1,
      underBase: 'ADMIN_API=/api',
    };
    // A name that holds the field separator cannot be carried.
    const piped: ExtractedFetchCall = { ...site(12, FILE, '`/api/repos`'), underBase: 'A|B=/api' };
    const routes = new Map([
      ['/api/repos', ['GET /api/repos']],
      ['/repos', ['GET /repos']],
    ]);

    processNextjsFetchRoutes(graph, [written, based, other, piped], routes);

    // The edge the written URL links names no base; the other names both, sorted.
    expect(reasons(graph).sort(compareCodeUnits)).toEqual([
      'fetch-url-match|fetches:4',
      'fetch-url-match|fetches:4|base:ADMIN_API=/api|base:API=/api',
    ]);
  });

  describe('a wrapper that sends one URL twice from one caller location', () => {
    const SEND = 'Function:src/client.ts:load';
    const routes = new Map([['/api/repos', ['GET /api/repos']]]);
    // Each send has a reading as written and one under the base; the two readings share its `site`.
    const reading = (sendSite: number, under: boolean): ExtractedFetchCall => ({
      ...site(3, FILE, under ? '`/api/repos`' : '`${API}/repos`'),
      site: sendSite,
      requestSite: '3:9',
      ...(under ? { underBase: 'API=/api' } : {}),
    });

    it('records one request for each send, the readings of a send being one', () => {
      const graph = createKnowledgeGraph();
      addCallable(graph, SEND, 2, 6);

      processNextjsFetchRoutes(
        graph,
        [reading(0, false), reading(0, true), reading(1, false), reading(1, true)],
        routes,
      );

      const field = `|site:3:9::${SEND}`;
      expect(reasons(graph)).toEqual([
        `fetch-url-match|fetches:2|via:${SEND}${field}${field}|base:API=/api`,
      ]);
    });

    it('records one request for a send whose two readings reach the route', () => {
      const graph = createKnowledgeGraph();
      addCallable(graph, SEND, 2, 6);

      processNextjsFetchRoutes(
        graph,
        [reading(0, true), { ...reading(0, true), fetchURL: '/api/repos' }],
        routes,
      );

      expect(reasons(graph)).toEqual([
        `fetch-url-match|via:${SEND}|site:3:9::${SEND}|base:API=/api`,
      ]);
    });
  });

  it('counts a request once when the method it is sent with leaves no route to link', () => {
    const graph = createKnowledgeGraph();
    // `${API}/repos` sent with POST: the route under the base serves GET only.
    const written: ExtractedFetchCall = { ...site(3, FILE, '`${API}/repos`'), site: 0 };
    const based: ExtractedFetchCall = {
      ...written,
      fetchURL: '`/api/repos`',
      underBase: 'API=/api',
      urlBase: { kind: 'path', path: '/api', method: 'POST' },
    };
    const routes = new Map([
      ['/api/repos', ['GET /api/repos']],
      ['/api/orders', ['GET /api/orders']],
    ]);

    processNextjsFetchRoutes(graph, [written, based, site(9, FILE, '/api/orders')], routes);

    // The request that links nothing and the one that links `/api/orders`: two requests.
    expect(reasons(graph)).toEqual(['fetch-url-match|fetches:2']);
  });

  describe('a request whose URL reaches only method-mounted routes', () => {
    // `GET /api/repos` is mounted for GET only: its key is in `methods` and not in `ordinary`.
    const mounts = {
      urls: new Map<string, string[]>(),
      methods: new Map([['GET /api/repos', 'GET']]),
      ordinary: new Set<string>(),
    };
    const routes = new Map([
      ['/api/repos', ['GET /api/repos']],
      ['/api/orders', ['GET /api/orders']],
    ]);

    it('counts a request under a base once when the method it is sent with reaches none of them', () => {
      const graph = createKnowledgeGraph();
      const written: ExtractedFetchCall = { ...site(3, FILE, '`${API}/repos`'), site: 0 };
      const based: ExtractedFetchCall = {
        ...written,
        fetchURL: '`/api/repos`',
        underBase: 'API=/api',
        urlBase: { kind: 'path', path: '/api', method: 'POST' },
      };

      processNextjsFetchRoutes(
        graph,
        [written, based, site(9, FILE, '/api/orders')],
        routes,
        undefined,
        mounts,
      );

      // The request that links nothing and the one that links `/api/orders`: two requests.
      expect(reasons(graph)).toEqual(['fetch-url-match|fetches:2']);
    });

    it('still counts nothing for a plain request whose method reaches none of them', () => {
      const graph = createKnowledgeGraph();
      const plain: ExtractedFetchCall = { ...site(3, FILE, '/api/repos'), httpMethod: 'POST' };

      processNextjsFetchRoutes(
        graph,
        [plain, site(9, FILE, '/api/orders')],
        routes,
        undefined,
        mounts,
      );

      expect(reasons(graph)).toEqual(['fetch-url-match']);
    });
  });

  describe('a request that links the URL it is written with and a relocated URL', () => {
    // `/api/repos` is served by an ordinary route; `POST /v2/repos` is mounted for POST and is
    // reached by the actual URL of a request sent with POST.
    const routes = new Map([
      ['/api/repos', ['GET /api/repos', 'POST /api/repos']],
      ['/v2/repos', ['POST /v2/repos']],
    ]);
    const mounts = {
      urls: new Map<string, string[]>(),
      methods: new Map([['POST /v2/repos', 'POST']]),
      ordinary: new Set<string>(),
    };

    it('counts each distinct linked URL of the site once', () => {
      const graph = createKnowledgeGraph();
      const relocated: ExtractedFetchCall = {
        ...site(3, FILE, '/api/repos'),
        site: 0,
        httpMethod: 'POST',
        mountedFetchURL: '/v2/repos',
      };

      processNextjsFetchRoutes(graph, [relocated], routes, undefined, mounts);

      const edges = [...graph.iterRelationshipsByType('FETCHES')];
      expect(edges.map((edge) => edge.targetId).sort(compareCodeUnits)).toEqual([
        'Route:POST /api/repos',
        'Route:POST /v2/repos',
      ]);
      expect(edges.map((edge) => edge.reason)).toEqual([
        'fetch-url-match|fetches:2',
        'fetch-url-match|fetches:2',
      ]);
    });

    it('counts the readings of the same request once for each URL they link', () => {
      const graph = createKnowledgeGraph();
      const written: ExtractedFetchCall = {
        ...site(3, FILE, '/api/repos'),
        site: 0,
        httpMethod: 'POST',
        mountedFetchURL: '/v2/repos',
      };

      processNextjsFetchRoutes(graph, [written, { ...written }], routes, undefined, mounts);

      expect(reasons(graph)).toEqual(['fetch-url-match|fetches:2', 'fetch-url-match|fetches:2']);
    });

    it('counts a request that links the one URL once', () => {
      const graph = createKnowledgeGraph();
      const plain: ExtractedFetchCall = {
        ...site(3, FILE, '/api/repos'),
        site: 0,
        httpMethod: 'GET',
      };

      processNextjsFetchRoutes(graph, [plain], routes, undefined, mounts);

      expect(reasons(graph)).toEqual(['fetch-url-match']);
    });
  });

  it('links a request written with a fragment to the route it reaches', () => {
    const graph = createKnowledgeGraph();

    processNextjsFetchRoutes(graph, [site(3, FILE, '/api/repos#top')], REPOS);

    expect([...graph.iterRelationshipsByType('FETCHES')].map((r) => r.targetId)).toEqual([
      'Route:GET /api/repos',
    ]);
  });

  it('counts nothing for a request that matches no route', () => {
    for (const unserved of [
      site(8, FILE, '/api/unserved'),
      // A reading under a base that no route serves, of a request of its own.
      { ...site(8, FILE, '/api/unserved'), site: 1, underBase: 'API=/api' },
    ]) {
      const graph = createKnowledgeGraph();
      processNextjsFetchRoutes(graph, [site(3), unserved], REPOS);
      // One request reaches the route: the file is no multi-fetch consumer.
      expect(reasons(graph)).toEqual(['fetch-url-match']);
    }
  });

  it('counts two calls that share no site as two, readings or not', () => {
    const graph = createKnowledgeGraph();
    const first: ExtractedFetchCall = { ...site(3), site: 0 };
    const second: ExtractedFetchCall = { ...site(9), site: 1 };

    processNextjsFetchRoutes(graph, [first, second], REPOS);

    expect(reasons(graph)).toEqual(['fetch-url-match|fetches:2']);
  });

  it('picks the innermost callable, a method or constructor as well as a function', () => {
    const graph = createKnowledgeGraph();
    addCallable(graph, 'Function:src/client.ts:outer', 10, 30);
    addCallable(graph, 'Function:src/client.ts:outer.inner', 12, 14);
    addCallable(graph, 'Method:src/client.ts:Client.load', 40, 45, 'Method');
    addCallable(graph, 'Constructor:src/client.ts:Client.constructor', 50, 52, 'Constructor');
    addCallable(graph, 'Class:src/client.ts:Client', 38, 60, 'Class');

    processNextjsFetchRoutes(graph, [site(13), site(42), site(51)], REPOS);

    expect(reasons(graph)).toEqual([
      'fetch-url-match|fetches:3' +
        '|via:Constructor:src/client.ts:Client.constructor' +
        '|via:Function:src/client.ts:outer.inner' +
        '|via:Method:src/client.ts:Client.load',
    ]);
  });

  it('leaves the reason as before when no callable contains the site', () => {
    const graph = createKnowledgeGraph();
    addCallable(graph, 'Function:src/client.ts:fetchRepos', 2, 6);

    // A module-scope call, and a file the graph has no spans for.
    processNextjsFetchRoutes(graph, [site(50), site(3, 'src/other.ts')], REPOS);

    expect(reasons(graph)).toEqual(['fetch-url-match', 'fetch-url-match']);
  });

  it('does not attribute a site to a callable of another file at the same lines', () => {
    const graph = createKnowledgeGraph();
    addCallable(graph, 'Function:src/client.ts:fetchRepos', 2, 6);
    addCallable(graph, 'Function:src/other.ts:load', 2, 6, 'Function', 'src/other.ts');

    processNextjsFetchRoutes(graph, [site(3, 'src/other.ts')], REPOS);

    expect(reasons(graph)).toEqual(['fetch-url-match|via:Function:src/other.ts:load']);
  });

  it('appends the attribution after the multi-fetch count', () => {
    const graph = createKnowledgeGraph();
    addCallable(graph, 'Function:src/client.ts:fetchRepos', 2, 6);
    addCallable(graph, 'Function:src/client.ts:readFile', 10, 14);
    const routes = new Map([
      ['/api/repos', ['GET /api/repos']],
      ['/api/file', ['GET /api/file']],
    ]);

    processNextjsFetchRoutes(graph, [site(3), site(12, FILE, '/api/file')], routes);

    expect(reasons(graph)).toEqual([
      'fetch-url-match|fetches:2|via:Function:src/client.ts:fetchRepos',
      'fetch-url-match|fetches:2|via:Function:src/client.ts:readFile',
    ]);
  });

  it('appends the attribution after the accessed keys', () => {
    const graph = createKnowledgeGraph();
    addCallable(graph, 'Function:src/client.ts:fetchRepos', 2, 6);
    const contents = new Map([[FILE, 'const { repos, total } = await res.json();']]);

    processNextjsFetchRoutes(graph, [site(3)], REPOS, contents);

    expect(reasons(graph)).toEqual([
      'fetch-url-match|keys:repos,total|via:Function:src/client.ts:fetchRepos',
    ]);
  });

  it('prefers the enclosing callable the parser recorded over the innermost span', () => {
    const graph = createKnowledgeGraph();
    // `const decode = (res) => res.json(); return fetch('/api/repos').then(decode);`
    // on one line: the helper's span is smaller, but the request belongs to fetchRepos.
    addCallable(graph, 'Function:src/client.ts:fetchRepos', 2, 4);
    addCallable(graph, 'Function:src/client.ts:fetchRepos.decode', 3, 3);

    processNextjsFetchRoutes(
      graph,
      [{ ...site(3), enclosingId: 'Function:src/client.ts:fetchRepos' }],
      REPOS,
    );

    expect(reasons(graph)).toEqual(['fetch-url-match|via:Function:src/client.ts:fetchRepos']);
  });

  it('falls back to the span when the recorded callable is not in the graph', () => {
    const graph = createKnowledgeGraph();
    addCallable(graph, 'Function:src/client.ts:fetchRepos', 2, 6);

    processNextjsFetchRoutes(
      graph,
      [{ ...site(3), enclosingId: 'Function:src/client.ts:skipped' }],
      REPOS,
    );

    expect(reasons(graph)).toEqual(['fetch-url-match|via:Function:src/client.ts:fetchRepos']);
  });

  it('does not use a same-line callable when the parser identified module scope', () => {
    const graph = createKnowledgeGraph();
    addCallable(graph, 'Function:src/client.ts:decode', 3, 3);

    processNextjsFetchRoutes(graph, [{ ...site(3), enclosingId: null }], REPOS);

    expect(reasons(graph)).toEqual(['fetch-url-match']);
  });

  it('leaves out an id that contains the field separator rather than splitting the reason', () => {
    const graph = createKnowledgeGraph();
    // A type tag from an overload collision can carry a union type.
    addCallable(graph, 'Function:src/client.ts:load#1~string|number', 2, 6);

    processNextjsFetchRoutes(graph, [site(3)], REPOS);

    expect(reasons(graph)).toEqual(['fetch-url-match']);
  });

  it('filters ordinary route matches by HTTP method when known and keeps all verbs when unknown (#4569)', () => {
    const cats = new Map([['/api/cats', ['GET /api/cats', 'POST /api/cats']]]);

    const getGraph = createKnowledgeGraph();
    processNextjsFetchRoutes(
      getGraph,
      [{ ...site(3, 'src/get.ts', '/api/cats'), httpMethod: 'GET' }],
      cats,
    );
    expect([...getGraph.iterRelationships()].map((r) => r.targetId)).toEqual([
      'Route:GET /api/cats',
    ]);

    const postGraph = createKnowledgeGraph();
    processNextjsFetchRoutes(
      postGraph,
      [{ ...site(3, 'src/post.ts', '/api/cats'), httpMethod: 'POST' }],
      cats,
    );
    expect([...postGraph.iterRelationships()].map((r) => r.targetId)).toEqual([
      'Route:POST /api/cats',
    ]);

    const unknownGraph = createKnowledgeGraph();
    processNextjsFetchRoutes(unknownGraph, [site(3, 'src/dyn.ts', '/api/cats')], cats);
    expect([...unknownGraph.iterRelationships()].map((r) => r.targetId).sort()).toEqual([
      'Route:GET /api/cats',
      'Route:POST /api/cats',
    ]);

    const wildcard = new Map([['/api/any', ['/api/any']]]);
    const wildcardGraph = createKnowledgeGraph();
    processNextjsFetchRoutes(
      wildcardGraph,
      [{ ...site(3, 'src/any.ts', '/api/any'), httpMethod: 'DELETE' }],
      wildcard,
    );
    expect([...wildcardGraph.iterRelationships()].map((r) => r.targetId)).toEqual([
      'Route:/api/any',
    ]);
  });

  it('preserves Express HEAD->GET fallback unless an explicit HEAD route exists (#4576)', () => {
    const routes = new Map([
      ['/headable', ['GET /headable']],
      ['/explicit', ['GET /explicit', 'HEAD /explicit']],
      ['/non-express', ['GET /non-express']],
    ]);
    const headFallback = new Set(['GET /headable', 'GET /explicit']);

    const graph = createKnowledgeGraph();
    processNextjsFetchRoutes(
      graph,
      [
        { ...site(3, 'src/h1.ts', '/headable'), httpMethod: 'HEAD' },
        { ...site(3, 'src/h2.ts', '/explicit'), httpMethod: 'HEAD' },
        { ...site(3, 'src/h3.ts', '/non-express'), httpMethod: 'HEAD' },
      ],
      routes,
      undefined,
      undefined,
      headFallback,
    );

    const byFile = (file: string) =>
      [...graph.iterRelationships()]
        .filter((r) => r.sourceId === `File:${file}`)
        .map((r) => r.targetId);

    expect(byFile('src/h1.ts')).toEqual(['Route:GET /headable']);
    expect(byFile('src/h2.ts')).toEqual(['Route:HEAD /explicit']);
    expect(byFile('src/h3.ts')).toEqual([]);
  });

  it('resolves HEAD across matching patterns before considering an Express GET fallback', () => {
    const routes = new Map([
      ['/users/:id', ['GET /users/:id']],
      ['/users/:userId', ['HEAD /users/:userId']],
    ]);
    const fallback = new Set(['GET /users/:id']);
    for (const ordered of [routes, new Map([...routes].reverse())]) {
      expect(matchFetchRouteKeys('/users/42', ordered, 'HEAD', fallback)).toEqual([
        'HEAD /users/:userId',
      ]);
    }
    // A HEAD registration outside the current mount cannot suppress a usable fallback.
    expect(
      matchFetchRouteKeys('/users/42', routes, 'HEAD', fallback, (key) => fallback.has(key)),
    ).toEqual(['GET /users/:id']);
    routes.set('/users/:name', ['HEAD /users/:name']);
    expect(matchFetchRouteKeys('/users/42', routes, 'HEAD', fallback)).toBeUndefined();
  });

  it('compares separate HEAD and GET registrations only on the same router and block', () => {
    const get = 'GET /orders/:id';
    const head = 'HEAD /orders/active';
    const routes = new Map([
      ['/orders/active', [head]],
      ['/orders/:id', [get]],
    ]);
    const registrations = new Map([
      [get, { stack: 'a', offset: 1 }],
      [head, { stack: 'b', offset: 2 }],
    ]);
    const targets = () => matchFetchRouteKeys('/orders/active', routes, 'HEAD', registrations);
    expect(targets()).toEqual([head]);
    registrations.set(head, { stack: 'a', offset: 2 });
    expect(targets()).toEqual([get]);
    registrations.set(head, { stack: 'a', offset: 1 });
    expect(targets()).toEqual([head]);
  });

  it('filters by HTTP method before URL specificity ranking when verb is known (#4576)', () => {
    const items = new Map([
      ['/items/old', ['GET /items/old']],
      ['/items/new', ['POST /items/new']],
    ]);

    const getGraph = createKnowledgeGraph();
    processNextjsFetchRoutes(
      getGraph,
      [{ ...site(3, 'src/get-item.ts', '/items/[param]'), httpMethod: 'GET' }],
      items,
    );
    expect([...getGraph.iterRelationships()].map((r) => r.targetId)).toEqual([
      'Route:GET /items/old',
    ]);

    const unknownGraph = createKnowledgeGraph();
    processNextjsFetchRoutes(unknownGraph, [site(3, 'src/dyn-item.ts', '/items/[param]')], items);
    expect([...unknownGraph.iterRelationships()]).toEqual([]);
  });
});
