/**
 * Unit tests for route extractors, tool detection patterns, and response shape parsing.
 */
import { describe, it, expect } from 'vitest';
import Parser from 'tree-sitter';
import TypeScript from 'tree-sitter-typescript';
import { TYPESCRIPT_QUERIES } from '../../src/core/ingestion/tree-sitter-queries.js';
import {
  nextjsFileToRouteURL,
  normalizeFetchURL,
  routeMatches,
} from '../../src/core/ingestion/route-extractors/nextjs.js';
import { getRustParser } from '../../src/core/ingestion/languages/rust/query.js';
import { extractAxumRoutes } from '../../src/core/ingestion/languages/rust/axum.js';
import { phpFileToRouteURL } from '../../src/core/ingestion/route-extractors/php.js';
import {
  extractMiddlewareChain,
  extractNextjsMiddlewareConfig,
  findNextjsMiddlewareFiles,
  selectNextjsMiddleware,
  middlewareMatcherMatchesRoute,
} from '../../src/core/ingestion/route-extractors/middleware.js';
import {
  detectStatusCode,
  extractResponseShapes,
  extractPHPResponseShapes,
} from '../../src/core/ingestion/route-extractors/response-shapes.js';

// ---------------------------------------------------------------------------
// Next.js route extractor
// ---------------------------------------------------------------------------

describe('nextjsFileToRouteURL', () => {
  it('extracts App Router API routes', () => {
    expect(nextjsFileToRouteURL('app/api/grants/route.ts')).toBe('/api/grants');
    expect(nextjsFileToRouteURL('app/api/users/route.js')).toBe('/api/users');
    expect(nextjsFileToRouteURL('app/api/auth/login/route.tsx')).toBe('/api/auth/login');
  });

  it('handles dynamic segments', () => {
    expect(nextjsFileToRouteURL('app/api/organizations/[slug]/grants/route.ts')).toBe(
      '/api/organizations/[slug]/grants',
    );
    expect(nextjsFileToRouteURL('app/api/users/[id]/route.ts')).toBe('/api/users/[id]');
  });

  it('only matches api/ routes in App Router', () => {
    // Non-API App Router routes should be excluded
    expect(nextjsFileToRouteURL('app/dashboard/route.ts')).toBeNull();
    expect(nextjsFileToRouteURL('app/(marketing)/about/route.ts')).toBeNull();
  });

  it('strips route groups from App Router paths', () => {
    expect(nextjsFileToRouteURL('app/(admin)/api/users/route.ts')).toBe('/api/users');
    expect(nextjsFileToRouteURL('app/(marketing)/api/newsletter/route.ts')).toBe('/api/newsletter');
  });

  it('extracts Pages Router API routes', () => {
    expect(nextjsFileToRouteURL('pages/api/auth/login.ts')).toBe('/api/auth/login');
    expect(nextjsFileToRouteURL('pages/api/users.ts')).toBe('/api/users');
  });

  it('strips /index suffix from Pages Router', () => {
    expect(nextjsFileToRouteURL('pages/api/index.ts')).toBe('/api');
  });

  it('returns null for non-route files', () => {
    expect(nextjsFileToRouteURL('src/components/Button.tsx')).toBeNull();
    expect(nextjsFileToRouteURL('src/lib/utils.ts')).toBeNull();
    expect(nextjsFileToRouteURL('app/page.tsx')).toBeNull();
  });

  it('handles Windows-style backslash paths', () => {
    expect(nextjsFileToRouteURL('app\\api\\grants\\route.ts')).toBe('/api/grants');
  });
});

// ---------------------------------------------------------------------------
// PHP route extractor
// ---------------------------------------------------------------------------

describe('phpFileToRouteURL', () => {
  it('extracts routes from api/ directory', () => {
    expect(phpFileToRouteURL('api/upload.php')).toBe('/api/upload');
    expect(phpFileToRouteURL('api/next_sign.php')).toBe('/api/next_sign');
    expect(phpFileToRouteURL('api/auth.php')).toBe('/api/auth');
  });

  it('handles nested api directories', () => {
    expect(phpFileToRouteURL('api/v2/users.php')).toBe('/api/v2/users');
  });

  it('returns null for non-api PHP files', () => {
    expect(phpFileToRouteURL('index.php')).toBeNull();
    expect(phpFileToRouteURL('includes/database.php')).toBeNull();
    expect(phpFileToRouteURL('vendor/lib/api/config.php')).toBeNull();
  });

  it('filters out non-handler files in api/', () => {
    expect(phpFileToRouteURL('api/_helpers.php')).toBeNull();
    expect(phpFileToRouteURL('api/helper_utils.php')).toBeNull();
    expect(phpFileToRouteURL('api/test_upload.php')).toBeNull();
    expect(phpFileToRouteURL('api/fixture_data.php')).toBeNull();
  });

  it('does not false-filter legitimate endpoints with substring matches', () => {
    // "contest" contains "test", "attestation" contains "test" — should NOT be filtered
    // Word-boundary regex only matches _test_ not substrings
    expect(phpFileToRouteURL('api/contest.php')).toBe('/api/contest');
    expect(phpFileToRouteURL('api/attestation.php')).toBe('/api/attestation');
    expect(phpFileToRouteURL('api/latest.php')).toBe('/api/latest');
    expect(phpFileToRouteURL('api/base64_encode.php')).toBe('/api/base64_encode');
  });

  it('returns null for non-PHP files', () => {
    expect(phpFileToRouteURL('api/readme.md')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Fetch URL normalization
// ---------------------------------------------------------------------------

describe('normalizeFetchURL', () => {
  it('passes through clean API URLs', () => {
    expect(normalizeFetchURL('/api/grants')).toBe('/api/grants');
    expect(normalizeFetchURL('/api/users/123')).toBe('/api/users/123');
  });

  it('strips query strings', () => {
    expect(normalizeFetchURL('/api/grants?page=1&limit=10')).toBe('/api/grants');
  });

  it('replaces template expressions with [param]', () => {
    expect(normalizeFetchURL('/api/organizations/${slug}/grants')).toBe(
      '/api/organizations/[param]/grants',
    );
  });

  it('strips backticks from template literals', () => {
    expect(normalizeFetchURL('`/api/grants`')).toBe('/api/grants');
  });

  it('accepts non-/api/ absolute paths', () => {
    expect(normalizeFetchURL('/v1/users')).toBe('/v1/users');
    expect(normalizeFetchURL('/graphql')).toBe('/graphql');
    expect(normalizeFetchURL('/dashboard')).toBe('/dashboard');
  });

  it('returns null for unresolvable patterns', () => {
    // String concatenation in source code: '/api/' + endpoint
    expect(normalizeFetchURL('/api/+endpoint')).toBeNull();
    // Function call wrapper
    expect(normalizeFetchURL('getApiUrl()')).toBeNull();
  });

  // A leading `${base}` before `/` is the backend's base URL, not a route
  // segment (#3488), as in the group layer (#3111).
  it.each([
    ['`${_backendUrl}/api/repos`', '/api/repos'],
    ['${_backendUrl}/api/file?${params}', '/api/file'],
    ['${scheme}${host}/api/x/${id}', '/api/x/[param]'],
    ['/${locale}/api/x', '/[param]/api/x'],
    ['${base}api/x', null],
    ['${proto}//host/api/x', null],
    ['${scheme}://${host}/api/x', null],
    // Nothing but params left would match every route of that depth.
    ['${base}/${id}', null],
    ['${base}/', null],
    ['${base}/${path}${query}', null],
    ['${base}/${id}.json', null],
    ['${base}/${dir}/${file}.php', null],
    // A `?` inside an interpolation does not end the path, and an
    // interpolation glued to the last static segment is a query or suffix.
    ['${_backendUrl}/api/processes${repo ? `?repo=${repo}` : ""}', '/api/processes'],
    ['/api/items${suffix}', '/api/items'],
  ])('reads the base-URL template %s as %s', (raw, expected) => {
    expect(normalizeFetchURL(raw)).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// Route matching
// ---------------------------------------------------------------------------

describe('routeMatches', () => {
  it('matches exact routes', () => {
    expect(routeMatches('/api/grants', '/api/grants')).toBe(true);
  });

  it('does not match different routes', () => {
    expect(routeMatches('/api/grants', '/api/users')).toBe(false);
  });

  it('does not match different segment counts', () => {
    expect(routeMatches('/api/grants', '/api/grants/123')).toBe(false);
  });

  it('matches dynamic segments on either side', () => {
    expect(routeMatches('/api/orgs/[param]', '/api/orgs/[slug]')).toBe(true);
    expect(routeMatches('/api/orgs/acme', '/api/orgs/[slug]')).toBe(true);
    expect(routeMatches('/api/orgs/[param]/grants', '/api/orgs/[slug]/grants')).toBe(true);
  });

  it('can omit an Express 4 parameter before a required segment', () => {
    expect(routeMatches('/users/posts', '/users/:id?/posts')).toBe(true);
    expect(routeMatches('/users/posts', '/users/:id(\\d+)?/posts')).toBe(true);
    expect(routeMatches('/users/42/posts', '/users/:id?/posts')).toBe(true);
    expect(routeMatches('/users/replies', '/users/:id?/posts')).toBe(false);
    expect(routeMatches('/users/posts', '/users/:id/posts')).toBe(false);
    expect(routeMatches('/users/posts', '/users/:id.json?/posts')).toBe(false);
    expect(routeMatches('/[param]/posts/42', '/users/:id?/posts/:post')).toBe(false);
  });

  it('keeps the alignment that spells the static segment when either parameter can be omitted', () => {
    expect(routeMatches('/users/[param]', '/:team?/users/:id?')).toBe(true);
    expect(routeMatches('/[param]/users', '/:team?/users/:id?')).toBe(true);
    expect(routeMatches('/other/[param]', '/:team?/users/:id?')).toBe(false);
  });

  it('omits multiple whole parameters independently around required segments', () => {
    expect(routeMatches('/users', '/users/:id?/:tab?')).toBe(true);
    expect(routeMatches('/', '/:team?/:id?')).toBe(true);
    const route = '/:org?/users/:id(\\d+)?/posts/:tab?';
    expect(routeMatches('/users/posts', route)).toBe(true);
    expect(routeMatches('/users/42/posts', route)).toBe(true);
    expect(routeMatches('/[param]/users/posts', route)).toBe(true);
    expect(routeMatches('/users/posts/recent', route)).toBe(true);
    expect(routeMatches('/users', route)).toBe(false);
    expect(routeMatches('/users/comments', route)).toBe(false);
    expect(routeMatches('/[param]/42/posts', route)).toBe(false);
    expect(routeMatches('/users', '/users/:id?/:tab.json?')).toBe(false);
  });

  it('only omits a segment made of one optional parameter with a complete constraint', () => {
    expect(routeMatches('/trains', '/trains/:from([A-Z]+)-:to([A-Z]+)?')).toBe(false);
    expect(routeMatches('/trains', '/trains/:from(a)(b)?')).toBe(false);
    expect(routeMatches('/trains', '/trains/:from((a)?')).toBe(false);
    expect(routeMatches('/trains', '/trains/:from([()A-Z]+)?')).toBe(true);
    expect(routeMatches('/trains', '/trains/:from([)A-Z]+)?')).toBe(true);
    expect(routeMatches('/trains', '/trains/:from(a\\)b)?')).toBe(true);
    expect(routeMatches('/trains', '/trains/:from((?:AB|CD)+)?')).toBe(true);
  });

  it('matches Axum colon dynamic segments against concrete and normalized fetches', () => {
    expect(
      routeMatches(
        '/api/v1/provider/accounts/acct-1/licenses',
        '/api/v1/provider/accounts/:id/licenses',
      ),
    ).toBe(true);
    expect(
      routeMatches(
        '/api/v1/provider/accounts/[param]/licenses/quantity',
        '/api/v1/provider/accounts/:id/licenses/quantity',
      ),
    ).toBe(true);
  });

  it('matches catch-all routes against longer paths', () => {
    expect(routeMatches('/api/docs/a/b/c', '/api/[...slug]')).toBe(true);
    expect(routeMatches('/api/proxy/x', '/api/[...slug]')).toBe(true);
    expect(routeMatches('/api/proxy/x/y/z', '/api/[...slug]')).toBe(true);
  });

  it('does not match catch-all when prefix segments differ', () => {
    expect(routeMatches('/v1/docs/a', '/api/[...slug]')).toBe(false);
  });

  it('does not match catch-all with too few segments', () => {
    expect(routeMatches('/', '/api/[...slug]')).toBe(false);
  });

  it('matches optional catch-all routes [[...slug]]', () => {
    expect(routeMatches('/api/docs/a/b', '/api/[[...slug]]')).toBe(true);
    expect(routeMatches('/api/proxy/x', '/api/[[...slug]]')).toBe(true);
  });

  it.each([
    ['/users/42', '/users/:id'],
    ['/users/42', '/users/{id}'],
    ['/api/users/me/avatar', '/api/users/:userId/avatar'],
    ['/api/a/b', '/api/:first/:second'],
    ['/api/[param]/files/7', '/api/:repo/files/:file'],
    ['/v2/items/x', '/v2/items/{item_id}'],
    ['/users/42', '/users/:id?'],
    ['/users/42', '/users/:id(\\d+)'],
    ['/users/42', '/users/:id(\\d+)?'],
    ['/users/42', '/users/{id:int}'],
    ['/42', '/:id'],
    ['/42/sessions', '/:projectId/sessions'],
    ['/users', '/users/:id?'],
    ['/users', '/users/:id(\\d+)?'],
  ])('the literal %s fills a param of %s', (fetchURL, routeURL) => {
    expect(routeMatches(fetchURL, routeURL)).toBe(true);
  });

  it.each([
    ['/[param]/42', '/users/:id'],
    ['/users/42/posts', '/users/:id/comments'],
    ['/users/42', '/users/:id.json'],
    ['/files/a', '/files/:name(\\w+).json'],
    ['/users/42', '/users/{id}.json'],
    ['/users/42', '/users/v:id'],
    ['/users/42', '/users/v{id}'],
    ['/items/42', '/items/{$}'],
    ['/items/42', '/items/:$id'],
    ['/users/42', '/users/*'],
    ['/users', '/users/:id'],
    ['/users', '/users/{id}'],
    ['/users', '/users/:id?/posts'],
  ])('the literal %s leaves alone %s', (fetchURL, routeURL) => {
    expect(routeMatches(fetchURL, routeURL)).toBe(false);
  });

  it('keeps a request param matching any segment when no literal fills a param', () => {
    expect(routeMatches('/[param]/sessions', '/:projectId/sessions')).toBe(true);
    expect(routeMatches('/users/[param]', '/users/{id}')).toBe(true);
    expect(routeMatches('/api/[param]/grants', '/api/orgs/grants')).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Rust Axum route extractor
// ---------------------------------------------------------------------------

describe('extractAxumRoutes', () => {
  const parseRoutes = (source: string) => extractAxumRoutes(getRustParser().parse(source).rootNode);

  it('uses mounted paths and ignores route text in strings and nested comments', () => {
    const routes = parseRoutes(
      [
        'fn routes() {',
        '  let _ = r##".route("/fake", get(fake))"##;',
        '  let _ = br#".route("/bytes", get(bytes))"#;',
        '  /* .route("/outer", get(a)) /* nested */ .route("/inner", get(b)) */',
        '  Router::new()',
        '    .route(/* mounted */ r#"/real"#, get(a))',
        '    .route("/next", get(b));',
        '}',
      ].join('\n'),
    );
    expect(routes).toEqual([
      { routePath: '/real', lineNumber: 6 },
      { routePath: '/next', lineNumber: 7 },
    ]);
  });

  it('decodes Rust strings before checking the leading slash and deduplicating routes', () => {
    const routes = parseRoutes(`
      Router::new()
        .route("/api/\\x75sers", get(a))
        .route("\\x2fapi/users", get(b))
        .route("\\u{2f}api/\\u{1F_980}", get(c))
        .route(r#"/api/\\x75sers"#, get(d))
        .route("/api/\\
           continued", get(e))
        .route("/escaped/\\\\x75/\\"/\\'", get(f))
    `);
    expect(routes.map((route) => route.routePath)).toEqual([
      '/api/users',
      '/api/🦀',
      String.raw`/api/\x75sers`,
      '/api/continued',
      String.raw`/escaped/\x75/"/'`,
    ]);
  });

  it('declines invalid Rust escapes, non-ASCII byte escapes and non-string literals', () => {
    for (const literal of [
      '"/bad/\\x80"',
      '"/bad/\\q"',
      '"/bad/\\u{D800}"',
      '"/bad/\\u{110000}"',
      '"/bad/\\u{_2f}"',
      '"/bad/\\u{000002f}"',
      'b"/bytes"',
      'cr"/c"',
    ]) {
      expect(parseRoutes(`Router::new().route(${literal}, get(a))`)).toEqual([]);
    }
  });

  it('extracts chained single-line and multiline Router::route declarations', () => {
    const routes = parseRoutes(`
      pub fn routes() -> axum::Router<State> {
        axum::Router::new()
          .route("/api/v1/workspace/billing/usage", get(my_usage_handler))
          .route(
            "/api/v1/provider/accounts/:id/licenses/quantity",
            put(update_account_license_quantity_handler),
          )
      }
    `);

    expect(routes.map((route) => route.routePath)).toEqual([
      '/api/v1/workspace/billing/usage',
      '/api/v1/provider/accounts/:id/licenses/quantity',
    ]);
  });

  it('requires router evidence through aliases, builder chains and visible bindings', () => {
    const routes = parseRoutes(`
      use axum::{routing::get, Router as App};
      use axum as web;
      fn routes(app: App<State>, other: Client) {
        let base = App::<State>::new().layer(auth);
        let router = base.route("/base", get(index)).with_state(state);
        router.route("/child", get(child));
        app.route("/param", get(index));
        web::Router::new().route("/alias", get(index));
        let typed: axum::Router<State> = factory();
        typed.route("/typed", get(index));
        other.route("/client", get(index));
        other::Router::new().route("/foreign", get(index));
        { let app = Client::new(); app.route("/shadowed", get(index)); }
        Client::new().route("/other", get(index)).route("/still-other", get(index));
        app.into_service().route("/service", get(index));
      }
    `);
    expect(routes.map((route) => route.routePath)).toEqual([
      '/base',
      '/child',
      '/param',
      '/alias',
      '/typed',
    ]);
  });

  it('respects module-local Router names and imports', () => {
    const routes = parseRoutes(`
      mod first {
        use other::Router;
        fn routes() { Router::new().route("/other", get(index)); }
      }
      mod second {
        struct Router;
        fn routes() { Router::new().route("/local", get(index)); }
      }
      mod third {
        use axum::Router;
        fn routes() { Router::new().route("/ok", get(index)); }
      }
    `);
    expect(routes.map((route) => route.routePath)).toEqual(['/ok']);
  });

  it('ignores non-absolute routes and deduplicates repeated paths', () => {
    const routes = parseRoutes(`
      Router::new()
        .route("relative", get(relative))
        .route("/api/v1/workspace/billing/usage", get(a))
        .route("/api/v1/workspace/billing/usage", post(b))
    `);

    expect(routes.map((route) => route.routePath)).toEqual(['/api/v1/workspace/billing/usage']);
  });
});

// ---------------------------------------------------------------------------
// Response shape extraction (brace-depth parser edge cases)
// ---------------------------------------------------------------------------

describe('response shape extraction edge cases', () => {
  const extractKeysFromContent = (content: string): string[] =>
    extractResponseShapes(content).responseKeys ?? [];

  it('extracts simple shorthand properties', () => {
    const keys = extractKeysFromContent('res.json({ data, total })');
    expect(keys).toEqual(['data', 'total']);
  });

  it('extracts key-value properties without their values', () => {
    // `grants` is a value here and a key in `{ grants }`. A value recorded as
    // a key hides the consumer that reads `.grants` from a `{ data }` response.
    const keys = extractKeysFromContent('res.json({ data: grants, count: 5 })');
    expect(keys).toEqual(['data', 'count']);
  });

  it('handles nested objects without extracting inner keys', () => {
    const keys = extractKeysFromContent(
      'res.json({ data: grants, pagination: { page: 1, total: 10 }, meta: "ok" })',
    );
    expect(keys).toContain('data');
    expect(keys).toContain('pagination');
    expect(keys).toContain('meta');
    expect(keys).not.toContain('page');
    expect(keys).not.toContain('total');
  });

  it('handles braces inside string literals', () => {
    const keys = extractKeysFromContent('res.json({ message: "Use { and } carefully", count: 5 })');
    expect(keys).toContain('message');
    expect(keys).toContain('count');
    expect(keys).not.toContain('and');
    expect(keys).not.toContain('carefully');
  });

  it('handles escaped quotes in strings', () => {
    const keys = extractKeysFromContent('res.json({ msg: "He said \\"hello\\"", ok: true })');
    expect(keys).toContain('msg');
    expect(keys).toContain('ok');
  });

  it('handles NextResponse.json pattern', () => {
    const keys = extractKeysFromContent(
      'return NextResponse.json({ data: grants, pagination: { page: 1 } })',
    );
    expect(keys).toContain('data');
    expect(keys).toContain('pagination');
    expect(keys).not.toContain('page');
  });

  it('returns empty for non-object arguments', () => {
    const keys = extractKeysFromContent('res.json("error")');
    expect(keys).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// Middleware chain extraction
// ---------------------------------------------------------------------------

describe('middleware chain extraction', () => {
  it('extracts triple-nested middleware chain', () => {
    const content = `export const POST = withRateLimit(withCSRF(withAuth(async (req) => { return NextResponse.json({ ok: true }); })));`;
    expect(extractMiddlewareChain(content)).toEqual({
      chain: ['withRateLimit', 'withCSRF', 'withAuth'],
      method: 'POST',
    });
  });

  it('extracts double-nested middleware chain', () => {
    const content = `export const GET = withAuth(withCache(handler));`;
    expect(extractMiddlewareChain(content)).toEqual({
      chain: ['withAuth', 'withCache'],
      method: 'GET',
    });
  });

  it('extracts single withX wrapper', () => {
    const content = `export const POST = withAuth(handler);`;
    expect(extractMiddlewareChain(content)).toEqual({ chain: ['withAuth'], method: 'POST' });
  });

  it('extracts from export default', () => {
    const content = `export default withAuth(handler);`;
    expect(extractMiddlewareChain(content)).toEqual({ chain: ['withAuth'], method: 'default' });
  });

  it('extracts from export default with nesting', () => {
    const content = `export default withRateLimit(withAuth(handler));`;
    expect(extractMiddlewareChain(content)).toEqual({
      chain: ['withRateLimit', 'withAuth'],
      method: 'default',
    });
  });

  it('stops at async keyword (arrow function body)', () => {
    const content = `export const POST = withAuth(async (req) => { return res.json({}); });`;
    expect(extractMiddlewareChain(content)).toEqual({ chain: ['withAuth'], method: 'POST' });
  });

  it('returns undefined for plain handler without wrappers', () => {
    const content = `export const POST = handler;`;
    expect(extractMiddlewareChain(content)).toBeUndefined();
  });

  it('returns undefined for non-middleware single wrapper', () => {
    // createHandler is not a withX pattern and chain length is 1
    const content = `export const POST = createHandler(config);`;
    expect(extractMiddlewareChain(content)).toBeUndefined();
  });

  it('handles multiple HTTP methods — uses first match', () => {
    const content = `
      export const GET = withCache(handler);
      export const POST = withAuth(withCSRF(handler));
    `;
    expect(extractMiddlewareChain(content)).toEqual({ chain: ['withCache'], method: 'GET' });
  });

  it('handles whitespace and newlines in chain', () => {
    const content = `export const POST = withRateLimit(\n  withAuth(\n    async (req) => {}\n  )\n);`;
    expect(extractMiddlewareChain(content)).toEqual({
      chain: ['withRateLimit', 'withAuth'],
      method: 'POST',
    });
  });

  it('handles DELETE method', () => {
    const content = `export const DELETE = withAuth(withAdmin(handler));`;
    expect(extractMiddlewareChain(content)).toEqual({
      chain: ['withAuth', 'withAdmin'],
      method: 'DELETE',
    });
  });

  it('returns undefined when no export pattern exists', () => {
    const content = `const handler = withAuth(doSomething);`;
    expect(extractMiddlewareChain(content)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Error response shape detection (detectStatusCode + separation logic)
// ---------------------------------------------------------------------------

describe('detectStatusCode', () => {
  it('detects Express .status(N).json() pattern', () => {
    const content = 'return res.status(400).json({ error: "bad request" })';
    const jsonPos = content.indexOf('.json');
    expect(detectStatusCode(content, jsonPos, -1)).toBe(400);
  });

  it('detects NextResponse.json({...}, { status: 400 }) pattern', () => {
    const content = 'return NextResponse.json({ error: "not found" }, { status: 404 })';
    const jsonPos = content.indexOf('.json');
    // Simulate closingBracePos at the end of first arg object
    const firstArgClose = content.indexOf('}');
    expect(detectStatusCode(content, jsonPos, firstArgClose)).toBe(404);
  });

  it('detects NextResponse.json({...}, { status: 200 }) as success', () => {
    const content = 'return NextResponse.json({ data: results }, { status: 200 })';
    const jsonPos = content.indexOf('.json');
    const firstArgClose = content.indexOf('}');
    expect(detectStatusCode(content, jsonPos, firstArgClose)).toBe(200);
  });

  it('returns undefined when no status code present', () => {
    const content = 'return NextResponse.json({ data: results })';
    const jsonPos = content.indexOf('.json');
    const firstArgClose = content.indexOf('}');
    expect(detectStatusCode(content, jsonPos, firstArgClose)).toBeUndefined();
  });

  it('detects .status(500).json() for server error', () => {
    const content =
      'res.status(500).json({ error: "Internal server error", code: "SERVER_ERROR" })';
    const jsonPos = content.indexOf('.json');
    expect(detectStatusCode(content, jsonPos, -1)).toBe(500);
  });

  it('detects status in second arg with extra properties', () => {
    const content = 'return NextResponse.json({ error: "fail" }, { status: 422, headers: {} })';
    const jsonPos = content.indexOf('.json');
    const firstArgClose = content.indexOf('}');
    expect(detectStatusCode(content, jsonPos, firstArgClose)).toBe(422);
  });
});

describe('error response shape separation', () => {
  it('separates success and error responses in NextResponse pattern', () => {
    const content = `
      export async function GET() {
        try {
          const data = await fetchData();
          return NextResponse.json({ data, pagination: { page: 1 } });
        } catch (e) {
          return NextResponse.json({ error: "Failed", message: e.message }, { status: 500 });
        }
      }
    `;
    const shapes = extractResponseShapes(content);
    expect(shapes.responseKeys).toEqual(['data', 'pagination']);
    expect(shapes.errorKeys).toEqual(['error', 'message']);
  });

  it('separates success and error responses in Express pattern', () => {
    const content = `
      app.get('/api/users', (req, res) => {
        try {
          const users = getUsers();
          res.json({ users, total });
        } catch (e) {
          res.status(500).json({ error: "Server error", code: "INTERNAL" });
        }
      });
    `;
    const shapes = extractResponseShapes(content);
    expect(shapes.responseKeys).toEqual(['users', 'total']);
    expect(shapes.errorKeys).toEqual(['error', 'code']);
  });

  it('handles multiple error status codes', () => {
    const content = `
      export async function POST(req) {
        if (!req.body) return NextResponse.json({ error: "No body" }, { status: 400 });
        if (!authorized) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
        return NextResponse.json({ data, id });
      }
    `;
    const shapes = extractResponseShapes(content);
    expect(shapes.responseKeys).toEqual(['data', 'id']);
    expect(shapes.errorKeys).toEqual(['error']);
  });

  it('falls back to all keys as responseKeys when no status codes present', () => {
    const content = `
      export async function GET() {
        return NextResponse.json({ data, count });
      }
    `;
    const shapes = extractResponseShapes(content);
    expect(shapes.responseKeys).toEqual(['data', 'count']);
    expect(shapes.errorKeys).toBeUndefined();
  });

  it('treats status 200 as success', () => {
    const content = `return NextResponse.json({ ok }, { status: 200 })`;
    const shapes = extractResponseShapes(content);
    expect(shapes.responseKeys).toEqual(['ok']);
    expect(shapes.errorKeys).toBeUndefined();
  });

  it('treats status 201 as success', () => {
    const content = `return NextResponse.json({ created, id }, { status: 201 })`;
    const shapes = extractResponseShapes(content);
    expect(shapes.responseKeys).toEqual(['created', 'id']);
    expect(shapes.errorKeys).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Next.js project-level middleware config extraction
// ---------------------------------------------------------------------------

describe('extractNextjsMiddlewareConfig', () => {
  it('extracts matcher array and named function export', () => {
    const content = `
      import { NextResponse, type NextRequest } from "next/server";
      export function middleware(request: NextRequest) {
        return NextResponse.next();
      }
      export const config = {
        matcher: ["/api/:path*", "/dashboard/:path*"],
      };
    `;
    const result = extractNextjsMiddlewareConfig(content);
    expect(result).toBeDefined();
    expect(result!.matchers).toEqual(['/api/:path*', '/dashboard/:path*']);
    expect(result!.exportedName).toBe('middleware');
  });

  it('extracts single string matcher', () => {
    const content = `
      export function middleware(req) {}
      export const config = { matcher: '/dashboard/:path*' };
    `;
    const result = extractNextjsMiddlewareConfig(content);
    expect(result!.matchers).toEqual(['/dashboard/:path*']);
  });

  it('extracts default export name as wrappedFunction', () => {
    const content = `
      import { auth } from '@/lib/auth';
      export default auth;
      export const config = { matcher: ['/api/:path*'] };
    `;
    const result = extractNextjsMiddlewareConfig(content);
    expect(result!.exportedName).toBe('auth');
    expect(result!.wrappedFunctions).toContain('auth');
    expect(result!.matchers).toEqual(['/api/:path*']);
  });

  it('extracts chain composition', () => {
    const content = `
      export default chain([withAuth, withI18n]);
      export const config = { matcher: ['/((?!api|_next).*)'] };
    `;
    const result = extractNextjsMiddlewareConfig(content);
    expect(result!.wrappedFunctions).toEqual(['withAuth', 'withI18n']);
  });

  it('extracts nested wrapper composition from default export', () => {
    const content = `
      export default withRateLimit(withAuth(handler));
      export const config = { matcher: ['/api/:path*'] };
    `;
    const result = extractNextjsMiddlewareConfig(content);
    expect(result!.wrappedFunctions).toEqual(['withRateLimit', 'withAuth']);
  });

  it('extracts regex-style negative lookahead matcher', () => {
    const content = `
      export function middleware(req) {}
      export const config = {
        matcher: ["/((?!api|_next/static|_next/image|favicon.ico|.*\\\\..*$).*)"],
      };
    `;
    const result = extractNextjsMiddlewareConfig(content);
    expect(result!.matchers).toHaveLength(1);
    expect(result!.matchers[0]).toContain('(?!api|_next');
  });

  it('treats middleware without config.matcher as match-all', () => {
    const content = `export function middleware(req) { return NextResponse.next(); }`;
    const result = extractNextjsMiddlewareConfig(content);
    expect(result).toBeDefined();
    expect(result!.matchers).toEqual([]);
    expect(result!.exportedName).toBe('middleware');
  });

  it('detects arrow function const export', () => {
    const content = `
      export const middleware = (req) => {
        return NextResponse.next();
      };
      export const config = { matcher: ['/dashboard/:path*'] };
    `;
    const result = extractNextjsMiddlewareConfig(content);
    expect(result).toBeDefined();
    expect(result!.exportedName).toBe('middleware');
    expect(result!.matchers).toEqual(['/dashboard/:path*']);
  });

  it('handles export default function middleware(...)', () => {
    const content = `export default function middleware(req) { return NextResponse.next(); }`;
    const result = extractNextjsMiddlewareConfig(content);
    expect(result).toBeDefined();
    expect(result!.exportedName).toBe('middleware');
  });

  it.each([
    ['a function', 'export function proxy(request) {}'],
    ['an async function', 'export async function proxy(request) {}'],
    ['a const', 'export const proxy = (request) => {};'],
    ['a const with a type', 'export const proxy: NextProxy = (request) => {};'],
    ['a default function', 'export default function proxy(request) {}'],
    ['a default function without a name', 'export default function (request) {}'],
    ['a default arrow', 'export default (request) => {};'],
    ['a default async arrow', 'export default async (request) => {};'],
    ['a default arrow without parentheses', 'export default request => {};'],
    ['a default async arrow without parentheses', 'export default async request => {};'],
    [
      'a default arrow with types',
      'export default async ({ nextUrl }: NextRequest): Promise<Response> => {};',
    ],
  ])('reads %s exported from a Next.js 16 proxy file', (_form, content) => {
    expect(extractNextjsMiddlewareConfig(content, 'proxy')).toEqual({
      matchers: [],
      exportedName: 'proxy',
      wrappedFunctions: [],
    });
  });

  it('extracts the functions a proxy is composed of', () => {
    const content = `
      export const proxy = chain([withAuth, withI18n]);
      export const config = { matcher: ['/api/:path*'] };
    `;
    expect(extractNextjsMiddlewareConfig(content, 'proxy')).toEqual({
      matchers: ['/api/:path*'],
      exportedName: 'proxy',
      wrappedFunctions: ['withAuth', 'withI18n'],
    });
  });

  it('ignores a typed middleware list, which other frameworks export too', () => {
    const content = 'export const middleware: RequestHandler[] = [];';
    expect(extractNextjsMiddlewareConfig(content)).toBeUndefined();
  });

  it('finds nothing in a proxy file that exports no proxy', () => {
    const content = `export const proxyTable = { '/api': 'http://localhost:3000' };`;
    expect(extractNextjsMiddlewareConfig(content, 'proxy')).toBeUndefined();
  });
});

describe('findNextjsMiddlewareFiles', () => {
  it.each([
    ['proxy.ts', 'app/api/orders/route.ts'],
    ['proxy.js', 'pages/api/orders.js'],
    ['src/proxy.ts', 'src/app/api/orders/route.ts'],
    ['src/proxy.jsx', 'src/pages/api/orders.jsx'],
  ])('finds %s next to %s', (file, routeFile) => {
    expect(findNextjsMiddlewareFiles([file, routeFile], [routeFile])).toEqual([
      { path: file, convention: 'proxy' },
    ]);
  });

  it('finds middleware files with or without a Next.js route', () => {
    const files = ['middleware.ts', 'src/middleware.js', 'lib/middleware.ts'];
    expect(findNextjsMiddlewareFiles(files, [])).toEqual([
      { path: 'middleware.ts', convention: 'middleware' },
      { path: 'src/middleware.js', convention: 'middleware' },
    ]);
  });

  it.each([
    ['the repository has no Next.js route', ['src/proxy.ts'], []],
    ['the Next.js app is in another folder', ['src/proxy.ts'], ['web/app/api/orders/route.ts']],
    ['the file is deeper in the app', ['src/lib/proxy.ts'], ['src/app/api/orders/route.ts']],
  ])('ignores a proxy file when %s', (_reason, files, routeFiles) => {
    expect(findNextjsMiddlewareFiles(files, routeFiles)).toEqual([]);
  });
});

describe('selectNextjsMiddleware', () => {
  const nextjsMiddleware = 'export function middleware(request) {}';
  const expressMiddleware = 'export const middleware: RequestHandler[] = [];';
  const nextjsProxy = 'export function proxy(request) {}';
  const devServerProxy = "export const proxyTable = { '/api': 'http://localhost:3000' };";

  it.each([
    [
      'the middleware of a project that has a proxy file too',
      { 'src/middleware.ts': nextjsMiddleware, 'src/proxy.ts': nextjsProxy },
      ['src/middleware.ts'],
    ],
    [
      'the proxy when the middleware file next to it is not for Next.js',
      { 'src/middleware.ts': expressMiddleware, 'src/proxy.ts': nextjsProxy },
      ['src/proxy.ts'],
    ],
    [
      'the proxy when a middleware file outside the project is not for Next.js',
      { 'middleware.ts': expressMiddleware, 'src/proxy.ts': nextjsProxy },
      ['src/proxy.ts'],
    ],
    [
      'the proxy of one project and the middleware of another',
      { 'middleware.ts': nextjsMiddleware, 'src/proxy.ts': nextjsProxy },
      ['middleware.ts', 'src/proxy.ts'],
    ],
    [
      'nothing when neither file exports one',
      { 'src/middleware.ts': expressMiddleware, 'src/proxy.ts': devServerProxy },
      [],
    ],
  ])('picks %s', (_reason, sources, expected) => {
    const contents = new Map(Object.entries(sources));
    const files = findNextjsMiddlewareFiles([...contents.keys()], ['src/app/api/orders/route.ts']);
    expect(selectNextjsMiddleware(files, contents).map((file) => file.path)).toEqual(expected);
  });
});

// ---------------------------------------------------------------------------
// Middleware matcher to route matching
// ---------------------------------------------------------------------------

describe('middlewareMatcherMatchesRoute', () => {
  it('matches prefix pattern with :path*', () => {
    expect(middlewareMatcherMatchesRoute('/api/:path*', '/api/users')).toBe(true);
    expect(middlewareMatcherMatchesRoute('/api/:path*', '/api/auth/login')).toBe(true);
    expect(middlewareMatcherMatchesRoute('/api/:path*', '/api')).toBe(true);
  });

  it('does not match unrelated routes with :path*', () => {
    expect(middlewareMatcherMatchesRoute('/dashboard/:path*', '/api/users')).toBe(false);
    expect(middlewareMatcherMatchesRoute('/api/:path*', '/v1/users')).toBe(false);
  });

  it('matches exact route', () => {
    expect(middlewareMatcherMatchesRoute('/login', '/login')).toBe(true);
    expect(middlewareMatcherMatchesRoute('/login', '/login/callback')).toBe(false);
  });

  it('matches regex-style negative lookahead pattern', () => {
    const matcher = '/((?!api|_next).*)';
    expect(middlewareMatcherMatchesRoute(matcher, '/dashboard')).toBe(true);
    expect(middlewareMatcherMatchesRoute(matcher, '/settings/profile')).toBe(true);
    expect(middlewareMatcherMatchesRoute(matcher, '/api')).toBe(false);
    expect(middlewareMatcherMatchesRoute(matcher, '/api/users')).toBe(false);
  });
});

describe('PHP response shape extraction', () => {
  it('extracts keys from short array syntax', () => {
    const content = `echo json_encode(['success' => true, 'data' => $items], JSON_UNESCAPED_UNICODE);`;
    const shapes = extractPHPResponseShapes(content);
    expect(shapes.responseKeys).toEqual(['success', 'data']);
    expect(shapes.errorKeys).toBeUndefined();
  });

  it('extracts keys from long array syntax', () => {
    const content = `echo json_encode(array('ok' => true, 'count' => $n));`;
    const shapes = extractPHPResponseShapes(content);
    expect(shapes.responseKeys).toEqual(['ok', 'count']);
  });

  it('classifies error responses by http_response_code', () => {
    const content = `
      http_response_code(401);
      echo json_encode(['error' => 'Unauthorized'], JSON_UNESCAPED_UNICODE);
    `;
    const shapes = extractPHPResponseShapes(content);
    expect(shapes.responseKeys).toBeUndefined();
    expect(shapes.errorKeys).toEqual(['error']);
  });

  it('separates success and error responses', () => {
    const content = `
      header('Content-Type: application/json');
      if (!is_logged_in()) {
        http_response_code(401);
        echo json_encode(['error' => 'Not logged in'], JSON_UNESCAPED_UNICODE);
        exit;
      }
      echo json_encode(['ok' => true, 'new_status' => $status], JSON_UNESCAPED_UNICODE);
    `;
    const shapes = extractPHPResponseShapes(content);
    expect(shapes.responseKeys).toEqual(['ok', 'new_status']);
    expect(shapes.errorKeys).toEqual(['error']);
  });

  it('handles multiple error status codes with exit boundaries', () => {
    const content = `
      if (!$user) {
        http_response_code(401);
        echo json_encode(['error' => 'Unauthorized'], JSON_UNESCAPED_UNICODE);
        exit;
      }
      if (!$valid) {
        http_response_code(400);
        echo json_encode(['error' => 'Invalid data', 'field' => 'name'], JSON_UNESCAPED_UNICODE);
        exit;
      }
      echo json_encode(['ok' => true, 'id' => $id], JSON_UNESCAPED_UNICODE);
    `;
    const shapes = extractPHPResponseShapes(content);
    expect(shapes.responseKeys).toEqual(['ok', 'id']);
    expect(shapes.errorKeys).toEqual(['error', 'field']);
  });

  it('detects status from header() pattern', () => {
    const content = `
      header('HTTP/1.1 403 Forbidden');
      echo json_encode(['error' => 'Forbidden', 'message' => 'Access denied']);
    `;
    const shapes = extractPHPResponseShapes(content);
    expect(shapes.errorKeys).toEqual(['error', 'message']);
  });

  it('skips json_encode with variable argument', () => {
    const content = `echo json_encode($data, JSON_UNESCAPED_UNICODE);`;
    const shapes = extractPHPResponseShapes(content);
    expect(shapes.responseKeys).toBeUndefined();
    expect(shapes.errorKeys).toBeUndefined();
  });

  it('extracts only top-level keys from nested arrays', () => {
    const content = `echo json_encode(['data' => ['nested' => true], 'total' => $count]);`;
    const shapes = extractPHPResponseShapes(content);
    expect(shapes.responseKeys).toEqual(['data', 'total']);
  });

  it('handles json_encode with flags after array', () => {
    const content = `echo json_encode(['export' => $data], JSON_PRETTY_PRINT | JSON_UNESCAPED_UNICODE);`;
    const shapes = extractPHPResponseShapes(content);
    expect(shapes.responseKeys).toEqual(['export']);
  });

  it('recognizes exit(N) as a boundary', () => {
    const content = `
      http_response_code(401);
      echo json_encode(['error' => 'Unauthorized']);
      exit(0);
      echo json_encode(['ok' => true, 'data' => $result]);
    `;
    const shapes = extractPHPResponseShapes(content);
    expect(shapes.responseKeys).toEqual(['ok', 'data']);
    expect(shapes.errorKeys).toEqual(['error']);
  });

  it('recognizes die("msg") as a boundary', () => {
    const content = `
      http_response_code(500);
      echo json_encode(['error' => 'DB error']);
      die('Fatal');
      echo json_encode(['items' => $list]);
    `;
    const shapes = extractPHPResponseShapes(content);
    expect(shapes.responseKeys).toEqual(['items']);
    expect(shapes.errorKeys).toEqual(['error']);
  });

  it('detects CGI Status header format', () => {
    const content = `
      header('Status: 404 Not Found');
      echo json_encode(['error' => 'Not found', 'code' => 'MISSING']);
    `;
    const shapes = extractPHPResponseShapes(content);
    expect(shapes.errorKeys).toEqual(['error', 'code']);
    expect(shapes.responseKeys).toBeUndefined();
  });
});

describe('navigator.sendBeacon and WebSocket route query captures', () => {
  it('captures sendBeacon as @route.fetch and WebSocket as @route.ws', () => {
    const parser = new Parser();
    parser.setLanguage(TypeScript.typescript);
    const query = new Parser.Query(TypeScript.typescript, TYPESCRIPT_QUERIES);
    const source = `
      navigator.sendBeacon('/api/site/fail', payload);
      navigator.sendBeacon?.('/api/room/seen', payload);
      new WebSocket(\`\${proto}://\${location.host}/api/page/live\`);
      new WebSocket('wss://example.com/api/voice/listen');
    `;
    const tree = parser.parse(source);
    const hits = query
      .matches(tree.rootNode)
      .filter((m) => m.captures.some((c) => c.name === 'route.fetch' || c.name === 'route.ws'))
      .map((m) => ({
        kind: m.captures.find((c) => c.name === 'route.fetch' || c.name === 'route.ws')?.name,
        url: m.captures.find((c) => c.name === 'route.url' || c.name === 'route.template_url')?.node
          .text,
      }));
    expect(hits).toEqual([
      { kind: 'route.fetch', url: '/api/site/fail' },
      { kind: 'route.fetch', url: '/api/room/seen' },
      { kind: 'route.ws', url: '`${proto}://${location.host}/api/page/live`' },
      { kind: 'route.ws', url: 'wss://example.com/api/voice/listen' },
    ]);
  });
});
