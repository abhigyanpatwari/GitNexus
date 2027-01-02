import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import JavaScript from 'tree-sitter-javascript';
import TypeScript from 'tree-sitter-typescript';
import {
  TYPESCRIPT_HTTP_PLUGIN,
  JAVASCRIPT_HTTP_PLUGIN,
} from '../../../src/core/group/extractors/http-patterns/node.js';
import { runProjectScan } from '../../helpers/run-project-scan.js';
import { resolveJsImport } from '../../../src/core/ingestion/languages/typescript/js-const-resolver.js';
import { normalizeRepoRelPath } from '../../../src/core/group/extractors/http-route-extractor.js';
import type { HttpDetection } from '../../../src/core/group/extractors/http-patterns/types.js';

const tsParser = new Parser();
tsParser.setLanguage(TypeScript.typescript);

// Compiled tree-sitter queries are grammar-bound, so a plugin must be driven
// with a tree parsed by ITS grammar.
const jsParser = new Parser();
jsParser.setLanguage(JavaScript);

/**
 * Drive the plugin the way the orchestrator does: a `prepareRepo` pre-pass over
 * a virtual repo, then a per-file `scan` with the resulting context.
 */
async function scanRepo(
  files: Record<string, string>,
  target: string,
  plugin = TYPESCRIPT_HTTP_PLUGIN,
): Promise<HttpDetection[]> {
  const parser = plugin === JAVASCRIPT_HTTP_PLUGIN ? jsParser : tsParser;
  const paths = Object.keys(files);
  const repoContext = await plugin.prepareRepo?.({
    repoPath: '/repo',
    files: paths,
    parser,
    readFile: (rel) => files[rel] ?? null,
    parseSource: (parser, src) => parser.parse(src),
  });
  const inputs = paths.map((filePath) => ({ filePath, tree: parser.parse(files[filePath]) }));
  const input = inputs.find((item) => item.filePath === target);
  if (!input) throw new Error(`Missing fixture file ${target}`);
  return [
    ...plugin.scan(input.tree, repoContext, target),
    ...(runProjectScan(plugin, inputs, repoContext).find(
      (file) => normalizeRepoRelPath(file.filePath) === normalizeRepoRelPath(target),
    )?.detections ?? []),
  ];
}

const consumers = (detections: HttpDetection[]) => detections.filter((d) => d.role === 'consumer');

/** `scanRepo`, but the pre-pass may fail on chosen files. */
async function scanRepoWithParse(
  files: Record<string, string>,
  target: string,
  parseSource: (parser: Parser, src: string) => Parser.Tree | null,
): Promise<HttpDetection[]> {
  const repoContext = await TYPESCRIPT_HTTP_PLUGIN.prepareRepo?.({
    repoPath: '/repo',
    files: Object.keys(files),
    parser: tsParser,
    readFile: (rel) => files[rel] ?? null,
    parseSource,
  });
  return TYPESCRIPT_HTTP_PLUGIN.scan(tsParser.parse(files[target]), repoContext, target);
}

// The shape the finding was reported against: a configured client in one file,
// a frozen route table in another, and call sites that reference both by name.
const AXIOS_CONFIG = `
  import axios from 'axios';
  const axiosInstance = axios.create({ baseURL: process.env.API_URL });
  const routeApiClient = axiosInstance;
  export default routeApiClient;
`;

const API_ROUTES = `
  export const API_ROUTE_PATH = {
    LINKS: "/links",
    EVENTS: "/events",
    CURATOR_LISTS: "/curator-lists",
  } as const;
`;

describe('JS/TS HTTP consumer resolution', () => {
  it('decodes escapes in both table values and interpolated consumer paths', async () => {
    const src = [
      String.raw`const PATHS = { ITEMS: '/api\x2fwidgets' };`,
      "const BASE = '/service';",
      'axios.get(PATHS.ITEMS);',
      'axios.get(`${BASE}\\u002Fuser\\x73`);',
    ].join('\n');
    const detections = await scanRepo({ 'src/client.ts': src }, 'src/client.ts');
    expect(
      consumers(detections)
        .map(({ path }) => path)
        .sort(),
    ).toEqual(['/api/widgets', '/service/users']);
  });

  // In an object literal a non-computed `__proto__` key sets the prototype, whatever its spelling
  // (`__proto__`, `'__proto__'`, `'\u005f_proto__'`, `"\x5f_proto__"`), and a string value is
  // ignored: node reports `PATHS.__proto__` as Object.prototype, never the string. Only the other
  // entries of the table are route paths.
  it.each([
    ['an identifier', "{ __proto__: '/fake', ITEMS: '/items' }"],
    ['a quoted string', "{ '__proto__': '/fake', ITEMS: '/items' }"],
    ['a unicode-escaped string', String.raw`{ '\u005f_proto__': '/fake', ITEMS: '/items' }`],
    ['a hex-escaped string', String.raw`{ "\x5f_proto__": '/fake', ITEMS: '/items' }`],
    ['an escaped identifier', String.raw`{ \u005f_proto__: '/fake', ITEMS: '/items' }`],
  ])('does not read a __proto__ key spelled as %s as a table entry', async (_spelling, table) => {
    const runtime = new Function(`const PATHS = ${table}; return PATHS.__proto__;`)();
    expect(typeof runtime).toBe('object');
    const src = [
      `const PATHS = ${table};`,
      'axios.get(PATHS.__proto__);',
      String.raw`axios.get(PATHS.\u005f_proto__);`,
      'axios.get(PATHS.ITEMS);',
    ].join('\n');
    const detections = await scanRepo({ 'src/client.ts': src }, 'src/client.ts');
    expect(consumers(detections).map(({ path }) => path)).toEqual(['/items']);
  });

  it('resolves a configured client and a table path imported from other files', async () => {
    const detections = await scanRepo(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'src/api-modules/shared/api-routes.ts': API_ROUTES,
        'src/api-modules/curators/curators.api.ts': `
          import routeApiClient from '@/lib/axios.config';
          import { API_ROUTE_PATH } from '@/api-modules/shared/api-routes';
          export async function getLists() {
            return routeApiClient.get(API_ROUTE_PATH.CURATOR_LISTS, {});
          }
        `,
      },
      'src/api-modules/curators/curators.api.ts',
    );

    expect(consumers(detections)).toContainEqual(
      expect.objectContaining({ role: 'consumer', method: 'GET', path: '/curator-lists' }),
    );
  });

  it('resolves relative imports for the client and the route table', async () => {
    const detections = await scanRepo(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'src/api/routes.ts': API_ROUTES,
        'src/api/links.api.ts': `
          import client from '../lib/axios.config';
          import { API_ROUTE_PATH } from './routes';
          export const load = () => client.post(API_ROUTE_PATH.LINKS);
        `,
      },
      'src/api/links.api.ts',
    );

    expect(consumers(detections)).toContainEqual(
      expect.objectContaining({ method: 'POST', path: '/links' }),
    );
  });

  it('folds a template partially, keeping the resolved prefix', async () => {
    const detections = await scanRepo(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'src/api/routes.ts': API_ROUTES,
        'src/api/curators.api.ts': `
          import client from '../lib/axios.config';
          import { API_ROUTE_PATH } from './routes';
          export const add = (eventId: string) =>
            client.post(\`\${API_ROUTE_PATH.CURATOR_LISTS}/\${eventId}/add-to-list\`);
        `,
      },
      'src/api/curators.api.ts',
    );

    // The unresolvable `${eventId}` stays a placeholder for consumer-side
    // normalization to read as {param}; the known prefix is no longer lost.
    expect(consumers(detections)).toContainEqual(
      expect.objectContaining({ path: '/curator-lists/${eventId}/add-to-list' }),
    );
  });

  it('resolves a `+` concatenation against an imported base constant', async () => {
    const detections = await scanRepo(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'src/api/base.ts': `export const BASE = "/api/v1";`,
        'src/api/users.api.ts': `
          import client from '../lib/axios.config';
          import { BASE } from './base';
          export const list = () => client.get(BASE + "/users");
        `,
      },
      'src/api/users.api.ts',
    );

    expect(consumers(detections)).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/api/v1/users' }),
    );
  });

  it('follows a barrel re-export to the defining module', async () => {
    const detections = await scanRepo(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'src/api/routes.ts': API_ROUTES,
        'src/api/index.ts': `export { API_ROUTE_PATH } from './routes';`,
        'src/api/events.api.ts': `
          import client from '../lib/axios.config';
          import { API_ROUTE_PATH } from './index';
          export const list = () => client.get(API_ROUTE_PATH.EVENTS);
        `,
      },
      'src/api/events.api.ts',
    );

    expect(consumers(detections)).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/events' }),
    );
  });

  // ─── Shapes real applications actually ship ────────────────────────

  it('proves a client built by a factory wrapper, not just a bare axios.create', async () => {
    const detections = await scanRepo(
      {
        // The shape Sourcerer-fe ships: the instance is an argument to a
        // decorator that returns the configured client.
        'src/lib/axios.config.ts': `
          import axios from 'axios';
          const routeApiClient = setupClientInterceptors({
            axiosInstance: axios.create({ baseURL: API_URL }),
            onError: (e) => e,
          });
          export default routeApiClient;
        `,
        'src/api/routes.ts': API_ROUTES,
        'src/api/links.api.ts': `
          import routeApiClient from '@/lib/axios.config';
          import { API_ROUTE_PATH } from '@/api/routes';
          export const load = () => routeApiClient.get(API_ROUTE_PATH.LINKS);
        `,
      },
      'src/api/links.api.ts',
    );

    expect(consumers(detections)).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/links' }),
    );
  });

  it('follows `export *` through a directory barrel', async () => {
    const detections = await scanRepo(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'src/api-modules/shared/api-routes.ts': API_ROUTES,
        'src/api-modules/shared/index.ts': `
          export * from "./api-routes";
          export * from "./query-keys";
        `,
        'src/api-modules/shared/query-keys.ts': `export const QUERY_KEYS = { A: "a" };`,
        'src/api-modules/curators/curators.api.ts': `
          import client from '@/lib/axios.config';
          import { API_ROUTE_PATH } from '@/api-modules/shared';
          export const get = () => client.get(API_ROUTE_PATH.CURATOR_LISTS);
        `,
      },
      'src/api-modules/curators/curators.api.ts',
    );

    expect(consumers(detections)).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/curator-lists' }),
    );
  });

  it('recognizes an aliased axios import', async () => {
    const detections = await scanRepo(
      {
        'src/lib/client.ts': `
          import ax from 'axios';
          export default ax.create({ baseURL: '/' });
        `,
        'src/api/routes.ts': API_ROUTES,
        'src/api/events.api.ts': `
          import client from '../lib/client';
          import { API_ROUTE_PATH } from './routes';
          export const list = () => client.get(API_ROUTE_PATH.EVENTS);
        `,
      },
      'src/api/events.api.ts',
    );

    expect(consumers(detections)).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/events' }),
    );
  });

  it('keeps literal segments of a template nested inside a substitution', async () => {
    const detections = await scanRepo(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'src/api/routes.ts': API_ROUTES,
        'src/api/events.api.ts': `
          import client from '../lib/axios.config';
          import { API_ROUTE_PATH } from './routes';
          export const unlike = (id: string) =>
            client.delete(\`\${API_ROUTE_PATH.EVENTS}\${\`/\${id}/unlike\`}\`);
        `,
      },
      'src/api/events.api.ts',
    );

    expect(consumers(detections)).toContainEqual(
      expect.objectContaining({ path: '/events/${id}/unlike' }),
    );
  });

  it('does not let a client built inside a callback vouch for the outer name', async () => {
    const detections = await scanRepo(
      {
        'src/thing.ts': `
          const thing = configure(() => axios.create({ baseURL: '/' }));
          export const read = () => thing.get('/users');
        `,
      },
      'src/thing.ts',
    );

    expect(consumers(detections)).toEqual([]);
  });

  // ─── Precision guards ──────────────────────────────────────────────

  it('does NOT emit an Express provider route as a consumer of itself', async () => {
    const detections = await scanRepo(
      {
        'src/server.ts': `
          import express from 'express';
          const router = express.Router();
          const app = express();
          router.get('/users', listUsers);
          app.post('/orders', createOrder);
        `,
      },
      'src/server.ts',
    );

    expect(consumers(detections)).toEqual([]);
    // …while still being seen as providers.
    expect(detections.filter((d) => d.role === 'provider').map((d) => d.path)).toEqual(
      expect.arrayContaining(['/users', '/orders']),
    );
  });

  it('does NOT claim an unproven receiver that merely has a .get method', async () => {
    const detections = await scanRepo(
      {
        'src/cache.ts': `
          const cache = new Map<string, string>();
          const store = { get: (k: string) => k };
          export const read = () => cache.get('/users') ?? store.get('/orders');
        `,
      },
      'src/cache.ts',
    );

    expect(consumers(detections)).toEqual([]);
  });

  it('refuses to resolve an import whose specifier matches two files', async () => {
    const detections = await scanRepo(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'a/shared/routes.ts': API_ROUTES,
        'b/shared/routes.ts': `export const API_ROUTE_PATH = { LINKS: "/other-links" } as const;`,
        'src/api/links.api.ts': `
          import client from '../lib/axios.config';
          import { API_ROUTE_PATH } from 'shared/routes';
          export const load = () => client.get(API_ROUTE_PATH.LINKS);
        `,
      },
      'src/api/links.api.ts',
    );

    // Two candidates for `shared/routes` — an unresolved path is correct here;
    // guessing either one would invent a cross-repo link.
    expect(consumers(detections)).toEqual([]);
  });

  // ─── Backward compatibility ────────────────────────────────────────

  it('still detects a bare axios call with a literal path and no repo context', () => {
    const detections = JAVASCRIPT_HTTP_PLUGIN.scan(
      jsParser.parse(`axios.get('/legacy'); axios.post('/legacy', body);`),
    );

    expect(consumers(detections)).toEqual([
      expect.objectContaining({ method: 'GET', path: '/legacy' }),
      expect.objectContaining({ method: 'POST', path: '/legacy' }),
    ]);
  });

  it('preserves the raw template when there is no repo context to fold against', () => {
    const detections = JAVASCRIPT_HTTP_PLUGIN.scan(jsParser.parse('axios.get(`/users/${id}`);'));

    expect(consumers(detections)).toContainEqual(expect.objectContaining({ path: '/users/${id}' }));
  });

  it('drops a non-literal path it cannot resolve rather than emitting its text', () => {
    const detections = JAVASCRIPT_HTTP_PLUGIN.scan(
      jsParser.parse(`axios.get(API_ROUTE_PATH.LINKS);`),
    );

    expect(consumers(detections)).toEqual([]);
  });

  // ─── Review findings: precision, termination and keying ────────────

  it('keys the fact map the same way on a platform that hands it backslashes', async () => {
    // glob v13 is called without `posix: true` and its walker joins with the
    // platform separator, so on Windows every path here arrives backslashed.
    const files = {
      'src\\lib\\axios.config.ts': AXIOS_CONFIG,
      'src\\api\\routes.ts': API_ROUTES,
      'src\\api\\links.api.ts': `
        import client from '../lib/axios.config';
        import { API_ROUTE_PATH } from './routes';
        export const load = () => client.get(API_ROUTE_PATH.LINKS);
      `,
    };

    expect(consumers(await scanRepo(files, 'src\\api\\links.api.ts'))).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/links' }),
    );
  });

  it('does NOT treat a container that merely HOLDS an axios instance as a client', async () => {
    const detections = await scanRepo(
      {
        'src/stores.ts': `
          import axios from 'axios';
          const registry = { http: axios.create({ baseURL: '/' }), version: 'v1' };
          const picked = MOCK ? memoryStore : axios.create({ baseURL: '/' });
          const pool = new Map([['api', axios.create({ baseURL: '/' })]]);
          export const read = () => [
            registry.get('/settings'),
            picked.get('/feature-flags'),
            pool.get('/tenant'),
          ];
        `,
      },
      'src/stores.ts',
    );

    expect(consumers(detections)).toEqual([]);
  });

  it('still proves the factory shape the containment rule existed for', async () => {
    const detections = await scanRepo(
      {
        'src/lib/client.ts': `
          import axios from 'axios';
          export default withRetries(setupInterceptors(axios.create({ baseURL: '/' })));
        `,
        'src/api/routes.ts': API_ROUTES,
        'src/api/links.api.ts': `
          import client from '../lib/client';
          import { API_ROUTE_PATH } from './routes';
          export const load = () => client.get(API_ROUTE_PATH.LINKS);
        `,
      },
      'src/api/links.api.ts',
    );

    expect(consumers(detections)).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/links' }),
    );
  });

  it('refuses a resolved constant that is not path-shaped', async () => {
    const detections = await scanRepo(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'src/api/strings.ts': `
          export const CONFIG = { TIMEOUT: "5000" } as const;
          export const MSG = { ERROR: "Could not reach the server" } as const;
        `,
        'src/api/calls.api.ts': `
          import api from '../lib/axios.config';
          import { CONFIG, MSG } from './strings';
          export const a = () => api.get(CONFIG.TIMEOUT);
          export const b = () => api.post(MSG.ERROR);
        `,
      },
      'src/api/calls.api.ts',
    );

    // "5000" normalizes to /{param} and matches every one-segment provider
    // route in the group; the message normalizes to a path with spaces in it.
    expect(consumers(detections)).toEqual([]);
  });

  it('keeps an all-numeric path that is written as a path', async () => {
    const detections = await scanRepo(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'src/api/legacy.api.ts': `
          import api from '../lib/axios.config';
          export const load = () => api.get('/123');
        `,
      },
      'src/api/legacy.api.ts',
    );

    // The leading slash is what separates a route from a folded timeout; the
    // consumer normalizer reads the segment as {param} either way.
    expect(consumers(detections)).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/123' }),
    );
  });

  it('refuses a path whose leading term never resolved', async () => {
    const detections = await scanRepo(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'src/api/unanchored.api.ts': `
          import client from '../lib/axios.config';
          const BASE = process.env.NEXT_PUBLIC_API_URL;
          export const a = (x, y) => client.get(\`\${x}\${y}\`);
          export const b = () => client.get(BASE + '/users');
        `,
      },
      'src/api/unanchored.api.ts',
    );

    // `${x}${y}` squashes to /{param}{param} and `${BASE}/users` to
    // /{param}/users — both exact-match real provider routes.
    expect(consumers(detections)).toEqual([]);
  });

  it('caps the folded output instead of building a path of unbounded length', async () => {
    const pad = 'a'.repeat(4000);
    const detections = await scanRepo(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'src/api/big.api.ts': `
          import client from '../lib/axios.config';
          const PAD = "/${pad}";
          export const load = () => client.get(PAD + PAD + PAD);
        `,
      },
      'src/api/big.api.ts',
    );

    // Each term is under the core's 8 192-char cap; their concatenation is not,
    // and the result is persisted into contractId / meta.path.
    expect(consumers(detections)).toEqual([]);
  });

  it('terminates on expressions deep enough to overflow the stack', async () => {
    // `scan` is contractually non-throwing: `sync.ts` turns a throw here into an
    // unexplained "missing repo" that silently drops every contract of every
    // kind for that repo. Both shapes recursed once per term before this.
    // 3 000 is near this tree-sitter build's own parse ceiling for a `+` chain;
    // nested templates parse to ~6 000, and at 4 000 the unbounded fold threw
    // `RangeError: Maximum call stack size exceeded` straight out of `scan`.
    const chain = Array.from({ length: 3000 }, (_, i) => `"/s${i}"`).join(' + ');
    let nested = '`/x`';
    for (let i = 0; i < 4000; i++) nested = '`${' + nested + '}`';

    await expect(
      scanRepo({ 'src/a.ts': `axios.get(${chain});` }, 'src/a.ts'),
    ).resolves.toBeDefined();
    await expect(
      scanRepo({ 'src/b.ts': `axios.get(${nested});` }, 'src/b.ts'),
    ).resolves.toBeDefined();
  });

  it('survives a file whose parse throws, and still resolves the rest of the repo', async () => {
    const detections = await scanRepoWithParse(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'src/api/routes.ts': API_ROUTES,
        'src/api/poison.ts': `export const X = "/x";`,
        'src/api/links.api.ts': `
          import client from '../lib/axios.config';
          import { API_ROUTE_PATH } from './routes';
          export const load = () => client.get(API_ROUTE_PATH.LINKS);
        `,
      },
      'src/api/links.api.ts',
      (parser, src) => {
        if (src.includes('"/x"')) throw new Error('ParseTimeoutError');
        return parser.parse(src);
      },
    );

    expect(consumers(detections)).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/links' }),
    );
  });

  it('sees an axios import declared below the binding that uses it', async () => {
    const detections = await scanRepo(
      {
        // ES module bindings are hoisted, so this is legal and binds the same `ax`.
        'src/lib/late.ts': `
          const client = ax.create({ baseURL: '/' });
          import ax from 'axios';
          export default client;
        `,
        'src/api/routes.ts': API_ROUTES,
        'src/api/links.api.ts': `
          import client from '../lib/late';
          import { API_ROUTE_PATH } from './routes';
          export const load = () => client.get(API_ROUTE_PATH.LINKS);
        `,
      },
      'src/api/links.api.ts',
    );

    expect(consumers(detections)).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/links' }),
    );
  });

  it('keeps a partially folded path whose unresolved term contains spaces', async () => {
    const detections = await scanRepo(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'src/api/routes.ts': API_ROUTES,
        'src/api/events.api.ts': `
          import client from '../lib/axios.config';
          import { API_ROUTE_PATH } from './routes';
          export const list = (draft: boolean, page?: number) => [
            client.get(\`\${API_ROUTE_PATH.EVENTS}/\${draft ? 'draft' : 'live'}\`),
            client.get(\`\${API_ROUTE_PATH.LINKS}/\${page ?? 1}\`),
          ];
        `,
      },
      'src/api/events.api.ts',
    );

    // The placeholder is a runtime value that consumer normalization reads as
    // {param}; its source text is not part of the path shape.
    expect(consumers(detections).map((d) => d.path)).toEqual(
      expect.arrayContaining(["/events/${draft ? 'draft' : 'live'}", '/links/${page ?? 1}']),
    );
  });

  it('does not remove a detection the literal axios receiver already produced', () => {
    // Before the query was widened this shape matched and normalized to
    // /{param}/users. Anchoring applies to what the widening newly admits, not
    // to output that already shipped.
    const detections = JAVASCRIPT_HTTP_PLUGIN.scan(
      jsParser.parse('axios.get(`${API_BASE}/users`); axios.get(`${a}${b}`);'),
    );

    expect(consumers(detections).map((d) => d.path)).toEqual(['${API_BASE}/users', '${a}${b}']);
  });

  it('caps the literal fallback of an oversized template too', async () => {
    const pad = 'a'.repeat(9000);
    const detections = await scanRepo(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'src/api/big.api.ts': `
          import client from '../lib/axios.config';
          export const load = (id: string) => client.get(\`/${pad}\${id}\`);
        `,
      },
      'src/api/big.api.ts',
    );

    expect(consumers(detections)).toEqual([]);
  });

  it('proves a client handed to a factory inside a nested options object', async () => {
    const detections = await scanRepo(
      {
        'src/lib/client.ts': `
          import axios from 'axios';
          export default createClient({ transport: { instance: axios.create({}) } });
        `,
        'src/lib/composed.ts': `
          import axios from 'axios';
          export default compose([axios.create({}), withAuth]);
        `,
        'src/api/routes.ts': API_ROUTES,
        'src/api/links.api.ts': `
          import nested from '../lib/client';
          import composed from '../lib/composed';
          import { API_ROUTE_PATH } from './routes';
          export const a = () => nested.get(API_ROUTE_PATH.LINKS);
          export const b = () => composed.get(API_ROUTE_PATH.EVENTS);
        `,
      },
      'src/api/links.api.ts',
    );

    expect(consumers(detections).map((d) => d.path)).toEqual(
      expect.arrayContaining(['/links', '/events']),
    );
  });

  it.each([
    "import type axios from 'axios';",
    "import type * as axios from './other';",
    "import { type client as axios } from './other';",
    "import axios from './other';",
    "import * as axios from './other';",
    "import { client as axios } from './other';",
    "const axios = require('./other');",
  ])('requires a live client when the file declares %s', async (binding) => {
    const files = {
      'src/other.ts':
        'export const client = { get() {}, create() { return this; } }; export default client;',
      'src/entry.ts': `${binding}
        import live from 'axios';
        const instance = axios.create();
        axios.get('/shadow');
        instance.get('/instance');
        live.get('/actual');`,
    };
    const detections = await scanRepo(files, 'src/entry.ts');
    expect(consumers(detections).map(({ path }) => path)).toEqual(['/actual']);
  });

  it('keeps forwarded bindings separate from private names in the barrel', async () => {
    const files = {
      'src/actual.ts': "export const Routes={save:'/remote'}; export const root='/external';",
      'src/barrel.ts': `const Routes = { save: '/local' };
        const namespace = { root: '/own' };
        const __default__ = '/private';
        export { Routes } from './actual';
        export * as namespace from './actual';
        export default '/public';
        axios.get(Routes.save); axios.get(namespace.root); axios.get(__default__);`,
      'src/entry.ts': `import value, { Routes, namespace } from './barrel';
        axios.get(Routes.save); axios.get(namespace.root); axios.get(value);`,
    };
    const paths = async (file: string) =>
      consumers(await scanRepo(files, file))
        .map(({ path }) => path)
        .sort();
    expect(await paths('src/barrel.ts')).toEqual(['/local', '/own', '/private']);
    expect(await paths('src/entry.ts')).toEqual(['/external', '/public', '/remote']);
  });

  it('checks public ownership before folding imported operands', async () => {
    const detections = await scanRepo(
      {
        'src/base.ts': `const Hidden = '/private';
        export type { Hidden };
        const root = '/public';
        export { root as Root };
        export const Paths = { save: '/save' };`,
        'src/barrel.ts': "export * from './base';",
        'src/entry.ts': `import { Hidden } from './base';
        import { Root, Paths } from './barrel';
        const indirect = Hidden;
        const secret = indirect + '/leaf';
        const live = Root + Paths.save;
        axios.get(indirect);
        axios.get(secret);
        axios.get(live);`,
      },
      'src/entry.ts',
    );
    expect(consumers(detections).map(({ path }) => path)).toEqual(['/public/save']);
  });

  it('resolves diamond stars by binding identity even when values match', async () => {
    const detections = await scanRepo(
      {
        'src/base.ts': `import ax from 'axios';
        export const api = ax.create();
        export const Routes = { save: '/save' };
        export { Routes as Alias };`,
        'src/other.ts': "export const Routes = { save: '/save' };",
        'src/mirror.ts': "export { Alias as Routes } from './base';",
        'src/shared.ts': "export * from './base'; export * from './mirror';",
        'src/conflict.ts': "export * from './base'; export * from './other';",
        'src/deep.ts': "export * from './conflict'; export * from './mirror';",
        'src/entry.ts': `import { Routes as Bad } from './conflict';
        import { Routes as Deep } from './deep';
        import { api, Routes as Good } from './shared';
        axios.get(Bad.save);
        axios.post(Deep.save);
        api.put(Good.save);`,
      },
      'src/entry.ts',
    );
    expect(consumers(detections).map(({ method, path }) => [method, path])).toEqual([
      ['PUT', '/save'],
    ]);
  });

  it('follows explicit CommonJS constant exports without exposing private or overwritten names', async () => {
    const detections = await scanRepo(
      {
        'src/lib.cjs': `const BASE_URL = '/api';
const SECRET = '/private';
module.exports = { BASE_URL };`,
        'src/named.cjs': "const root = '/aliased'; module.exports = { BASE_URL: root };",
        'src/property.cjs': "const root = '/property'; exports.BASE_URL = root;",
        'src/changed.cjs':
          "const BASE_URL = '/old'; module.exports = { BASE_URL }; module.exports = {};",
        'src/leaked.cjs':
          "const BASE_URL = '/old'; module.exports = { BASE_URL }; mutate(module.exports);",
        'src/shadow.cjs':
          "const BASE_URL = '/local'; function f(module) { module.exports = { BASE_URL }; }",
        'src/entry.js': `import { BASE_URL, SECRET } from './lib.cjs';
import { BASE_URL as other } from './named.cjs';
import { BASE_URL as direct } from './property.cjs';
import { BASE_URL as replaced } from './changed.cjs';
import { BASE_URL as escaped } from './leaked.cjs';
import { BASE_URL as shadow } from './shadow.cjs';
axios.get(BASE_URL + '/users');
axios.post(other + '/create');
axios.put(direct + '/modify');
axios.get(SECRET + '/users');
axios.get(replaced + '/stale');
axios.get(escaped + '/stale');
axios.get(shadow + '/private');`,
      },
      'src/entry.js',
    );
    expect(consumers(detections).map(({ method, path }) => [method, path])).toEqual([
      ['GET', '/api/users'],
      ['POST', '/aliased/create'],
      ['PUT', '/property/modify'],
    ]);
  });

  it('distinguishes a required CommonJS object from named exports and an ES default', async () => {
    const files = {
      'lib.cjs': "const BASE_URL = '/api', SECRET = '/private'; module.exports = { BASE_URL };",
      'object.cjs': `const root = '/object', BASE_URL = '/decoy', fallback = '/property';
module.exports = { version: 1, BASE_URL: root, default: fallback };`,
      'direct.cjs': "const root = '/field'; exports.BASE_URL = root;",
      'barrel.mjs': "export { default as forwarded } from './object.cjs';",
      'esm.mjs': "export const BASE_URL = '/named'; export default { BASE_URL: '/esm' };",
      'entry.cjs': `const paths = require('./lib.cjs');
const table = require('./object.cjs');
const direct = require('./direct.cjs');
const esm = require('./esm.mjs');
const users = paths.BASE_URL + '/users';
axios.get(users);
axios.get(table.BASE_URL);
axios.get(table.default);
axios.get(direct.BASE_URL);
axios.get(esm.BASE_URL);
axios.get(esm.default.BASE_URL);
axios.get(paths.SECRET);
axios.get(table + '/wrong');`,
      'entry.mjs': `import paths, * as ns from './object.cjs';
import bare from './default.cjs';
import { forwarded } from './barrel.mjs';
axios.get(paths.BASE_URL);
axios.get(paths.default);
axios.get(ns.default.BASE_URL + '/namespace');
axios.get(forwarded.BASE_URL + '/forwarded');
axios.get(ns.BASE_URL + '/hidden');
axios.get(bare);`,
      'default.cjs': "const fallback='/ignored'; module.exports = {default: fallback};",
    };
    expect(consumers(await scanRepo(files, 'entry.cjs')).map(({ path }) => path)).toEqual([
      '/api/users',
      '/object',
      '/property',
      '/field',
      '/named',
      '/esm',
    ]);
    expect(consumers(await scanRepo(files, 'entry.mjs')).map(({ path }) => path)).toEqual([
      '/object',
      '/property',
      '/object/namespace',
      '/object/forwarded',
    ]);
  });

  it.each([JAVASCRIPT_HTTP_PLUGIN, TYPESCRIPT_HTTP_PLUGIN])(
    '$name tracks each CommonJS wrapper parameter through its own var initializer',
    async (plugin) => {
      const files = {
        'module.cjs':
          "var exports={}; const BASE='/api'; module.exports={BASE}; exports.BASE='/local';",
        'exports.cjs':
          "var module={exports:{}}; const BASE='/live'; exports.BASE=BASE; module.exports.BASE='/local';",
        'unchanged.cjs': "var exports; const BASE='/original'; exports.BASE=BASE;",
        'local.cjs': "var exports={}; const BASE='/private'; exports.BASE=BASE;",
        'other.cjs': "var module={}; const BASE='/private'; module.exports={BASE};",
        'deferred.cjs':
          "const BASE='/stale';exports.BASE=BASE;update();var module={};function update(){module.exports.BASE='/new'}",
        'entry.cjs': `const m=require('./module.cjs'), e=require('./exports.cjs'), same=require('./unchanged.cjs');
const local=require('./local.cjs'), other=require('./other.cjs'), late=require('./deferred.cjs');
axios.get(m.BASE);
axios.get(e.BASE);
axios.get(same.BASE);
axios.get(local.BASE);
axios.get(other.BASE);
axios.get(late.BASE);`,
      };
      const result = consumers(await scanRepo(files, 'entry.cjs', plugin));
      expect(result.map(({ path }) => path)).toEqual(['/api', '/live', '/original']);
    },
  );

  it.each([JAVASCRIPT_HTTP_PLUGIN, TYPESCRIPT_HTTP_PLUGIN])(
    '$name invalidates the CommonJS receiver of an invoked method across consumers',
    async (plugin) => {
      const source = "const BASE='/old'; module.exports={ BASE, update(){ this.BASE='/new' } };";
      for (const call of [
        'paths.update()',
        '(paths.update)()',
        "(paths)['update']()",
        'paths[key]()',
        'paths?.update?.()',
        "require('./paths.cjs').update()",
      ]) {
        const files = {
          'paths.cjs': source,
          'safe.cjs': source,
          'writer.cjs': `const paths=require('./paths.cjs'), key='update'; ${call};
const safe=require('./safe.cjs');
function local(safe) { safe.update() }
safe.BASE.toUpperCase();`,
          'entry.cjs': `require('./writer.cjs');
const changed=require('./paths.cjs'), safe=require('./safe.cjs');
axios.get(changed.BASE);
axios.get(safe.BASE+'/stable');`,
        };
        const result = consumers(await scanRepo(files, 'entry.cjs', plugin));
        expect(
          result.map(({ path }) => path),
          call,
        ).toEqual(['/old/stable']);
      }
    },
  );

  it.each([JAVASCRIPT_HTTP_PLUGIN, TYPESCRIPT_HTTP_PLUGIN])(
    '$name invalidates CommonJS objects reached through a dynamic namespace key',
    async (plugin) => {
      const paths = "const BASE_URL='/old'; module.exports={BASE_URL};";
      for (const change of [
        "ns[key].BASE_URL = '/new';",
        "const obj = ns[key]; obj.BASE_URL = '/new';",
        'delete ns[key].BASE_URL;',
      ]) {
        const files = {
          'paths.cjs': paths,
          'safe.cjs': paths,
          'paths.mjs': "export {default as paths, BASE_URL as copy} from './paths.cjs';",
          'api.mjs': "export * from './paths.mjs';",
          'writer.mjs': "import * as ns from './api.mjs'; const key = 'paths'; " + change,
          'entry.mjs': `import './writer.mjs';
import * as ns from './api.mjs';
import same from './paths.cjs';
import safe from './safe.cjs';
axios.get(ns.paths.BASE_URL);
axios.get(same.BASE_URL);
axios.get(ns.copy + '/snapshot');
axios.get(safe.BASE_URL + '/safe');`,
        };
        const calls = consumers(await scanRepo(files, 'entry.mjs', plugin));
        expect(
          calls.map(({ path }) => path),
          change,
        ).toEqual(['/old/snapshot', '/old/safe']);
      }
    },
  );

  it('keeps namespace reads and invalidates writes only within the selected namespace', async () => {
    const files = {
      'paths.cjs': "const BASE_URL='/old'; module.exports={BASE_URL};",
      'safe.cjs': "const BASE_URL='/safe'; module.exports={BASE_URL};",
      'barrel.mjs': "export {default as paths} from './paths.cjs';",
      'api.mjs':
        "export * as routes from './barrel.mjs'; export {default as stable} from './safe.cjs';",
      'entry.mjs': `import * as ns from './api.mjs';
const key = 'paths';
void ns[key];
ns.routes[key].BASE_URL = '/new';
axios.get(ns.routes.paths.BASE_URL);
axios.get(ns.stable.BASE_URL);`,
    };
    expect(consumers(await scanRepo(files, 'entry.mjs')).map(({ path }) => path)).toEqual([
      '/safe',
    ]);
  });

  it.each([JAVASCRIPT_HTTP_PLUGIN, TYPESCRIPT_HTTP_PLUGIN])(
    '$name invalidates methods on the producer and its namespace view',
    async (plugin) => {
      const source = "const BASE='/old'; module.exports={ BASE, update(){ this.BASE='/new' } };";
      const files = {
        'paths.cjs': source,
        'producer.cjs': source + 'module.exports.update();',
        'api.mjs': "export {default as paths} from './paths.cjs';",
        'writer.mjs': "import * as api from './api.mjs'; const key='update'; api.paths[key]?.();",
        'entry.mjs': `import './writer.mjs';
import paths, {BASE as copy} from './paths.cjs';
import producer from './producer.cjs';
axios.get(paths.BASE);
axios.get(producer.BASE);
axios.get(copy+'/snapshot');`,
      };
      const result = consumers(await scanRepo(files, 'entry.mjs', plugin));
      expect(result.map(({ path }) => path)).toEqual(['/old/snapshot']);
    },
  );

  it.each([JAVASCRIPT_HTTP_PLUGIN, TYPESCRIPT_HTTP_PLUGIN])(
    '$name invalidates a CommonJS path when a getter can change its receiver',
    async (plugin) => {
      for (const getter of [
        "get force(){ this.BASE='/new' }",
        "get ['force'](){ (() => { this['BASE']='/new' })() }",
        "get force(){ Object.assign(this, {BASE:'/new'}) }",
        "get force(){ (this.update)() }, update(){ this.BASE='/new' }",
      ]) {
        const source = `const BASE='/old'; module.exports={BASE, ${getter}};`;
        const files = {
          'paths.cjs': 'var exports={}; ' + source,
          'producer.cjs': 'var module; ' + source + ' void module.exports.force;',
          'writer.cjs': "const paths=require('./paths.cjs'); void paths.force;",
          'entry.cjs': `require('./writer.cjs');
const paths=require('./paths.cjs'), producer=require('./producer.cjs');
axios.get(paths.BASE);
axios.get(producer.BASE);`,
        };
        expect(consumers(await scanRepo(files, 'entry.cjs', plugin)), getter).toEqual([]);
      }
    },
  );

  it.each([JAVASCRIPT_HTTP_PLUGIN, TYPESCRIPT_HTTP_PLUGIN])(
    '$name keeps harmless getters, ordinary methods and independent CommonJS objects',
    async (plugin) => {
      const files = {
        'safe.cjs': `const BASE='/safe'; module.exports={
  BASE, get force(){ return this.BASE }, update(){ this.BASE='/changed' },
  get factory(){ return function(){ this.BASE='/other' } }
};`,
        'local.cjs':
          "var module={exports:{get force(){ delete this.BASE }}}; const BASE='/live'; exports.BASE=BASE;",
        'replaced.cjs':
          "module.exports={get force(){ delete this.BASE }}; const BASE='/fresh'; module.exports={BASE};",
        'entry.cjs': `const safe=require('./safe.cjs'), local=require('./local.cjs'), fresh=require('./replaced.cjs');
void safe.force;
void safe.factory;
axios.get(safe.BASE);
axios.get(local.BASE);
axios.get(fresh.BASE);`,
      };
      expect(consumers(await scanRepo(files, 'entry.cjs', plugin)).map(({ path }) => path)).toEqual(
        ['/safe', '/live', '/fresh'],
      );
    },
  );

  it('declines changed, escaped or shadowed CommonJS path objects', async () => {
    const files = {
      'removed.cjs': "const BASE_URL='/old'; module.exports={ BASE_URL }; module.exports={};",
      'changed.cjs':
        "const BASE_URL='/old'; module.exports={ BASE_URL }; module.exports.BASE_URL='/now';",
      'leaked.cjs':
        "const BASE_URL='/possible'; module.exports={ BASE_URL }; mutate(module.exports);",
      'mutated.cjs': "const BASE_URL='/known'; module.exports={ BASE_URL };",
      'shadow.cjs': "const BASE_URL='/not-this'; module.exports={ BASE_URL };",
      'entry.cjs': `const removed = require('./removed.cjs');
const changed = require('./changed.cjs');
const leaked = require('./leaked.cjs');
const mutated = require('./mutated.cjs');
const second = require('./mutated.cjs');
const safe = require('./safe.cjs');
const paths = require('./shadow.cjs');
mutated.BASE_URL = '/new';
axios.get(removed.BASE_URL);
axios.get(changed.BASE_URL);
axios.get(leaked.BASE_URL);
axios.get(mutated.BASE_URL);
axios.get(second.BASE_URL);
axios.get(safe.BASE_URL);
function read(paths) { axios.get(paths.BASE_URL) }
const classes = require('./shadow-classes.cjs');
function nested() {class classes {static BASE_URL='/updated';} axios.get(classes.BASE_URL)}
var alias=require('./shadow-var.cjs'); var alias={}; axios.get(alias.BASE_URL)`,
      'safe.cjs': "const BASE_URL='/safe'; module.exports={ BASE_URL };",
      'shadow-classes.cjs': "const BASE_URL='/stale'; module.exports = {BASE_URL};",
      'shadow-var.cjs': "const BASE_URL='/stale'; module.exports = {BASE_URL};",
      'entry.mjs': `import paths from './mutated.cjs';
import shadow from './shadow.cjs';
import safe from './safe.cjs';
paths.BASE_URL = '/new';
axios.get(paths.BASE_URL);
function read(shadow) { axios.get(shadow.BASE_URL); }
axios.get(safe.BASE_URL);`,
    };
    expect(consumers(await scanRepo(files, 'entry.cjs')).map(({ path }) => path)).toEqual([
      '/safe',
    ]);
    expect(consumers(await scanRepo(files, 'entry.mjs')).map(({ path }) => path)).toEqual([
      '/safe',
    ]);
  });

  it.each([JAVASCRIPT_HTTP_PLUGIN, TYPESCRIPT_HTTP_PLUGIN])(
    '$name checks a changed CommonJS default after resolving its module',
    async (plugin) => {
      const stale = "const BASE_URL='/stale'; module.exports={ BASE_URL };";
      const files = {
        'lib.js': stale,
        'lib.cjs': "const BASE_URL='/other'; module.exports={ BASE_URL };",
        'loose.js': stale,
        'copy.js': stale,
        'shadow.js': stale,
        'escaped.js': stale,
        'safe.js': "const BASE_URL='/safe'; module.exports={ BASE_URL };",
        'paths.js': "export default '/scalar';",
        'api.js': "const api='/ordinary'; export { api as 'default' };",
        'client.js': "import ax from 'axios'; const client=ax.create(); export default client;",
        'reexport.mjs':
          "import paths from './copy.js'; paths.BASE_URL='/changed'; export { paths as forwarded };",
        'forward.mjs': "export { default as Stable } from './safe.js';",
        'entry.mjs': `import routes from './lib.js';
import again from './lib';
import canonical from './nested/../lib.js';
import other from './lib.cjs';
import * as ns from './lib.js';
import loose from './loose';
import safe from './safe';
import shadow from './shadow.js';
import { 'default' as escaped } from './escaped';
import route from './paths';
import bound from './api.js';
import client from './client';
import { forwarded } from './reexport.mjs';
import { Stable, Stable as copy } from './forward.mjs';
routes.BASE_URL='/current';
loose.BASE_URL='/current';
mutate(escaped);
axios.get(routes.BASE_URL);
axios.get(again.BASE_URL+'/again');
axios.get(canonical.BASE_URL);
axios.get(other.BASE_URL);
axios.get(ns.default.BASE_URL+'/via-namespace');
axios.get(loose.BASE_URL+'/loose');
function read(shadow) { axios.get(shadow.BASE_URL); }
axios.get(escaped.BASE_URL);
axios.get(forwarded.BASE_URL);
axios.get(safe.BASE_URL);
axios.get(Stable.BASE_URL+'/alias');
axios.get(copy.BASE_URL+'/duplicate');
axios.get(route);
client.get(bound);`,
      };
      const result = consumers(await scanRepo(files, 'entry.mjs', plugin));
      expect(result.map(({ path }) => path)).toEqual([
        '/other',
        '/safe',
        '/safe/alias',
        '/safe/duplicate',
        '/scalar',
        '/ordinary',
      ]);
    },
  );

  it.each([JAVASCRIPT_HTTP_PLUGIN, TYPESCRIPT_HTTP_PLUGIN])(
    '$name matches quoted export names without confusing strings with loader keys',
    async (plugin) => {
      const files = {
        'lib.mjs': `const root = '/normal', Routes = { BASE_URL: '/quoted' };
const marker = { BASE_URL: '/marker' }, star = { BASE_URL: '/star' };
export const BASE_URL = '/decoy';
export { root as Plain, Routes as 'Routes', marker as '*require*', star as '*' };
export { root as 'path with space', root as 'B\\u0041SE' };`,
        'via.mjs': `export { "Routes" as 'table', "Plain" as Through, "*require*" as Marker,
  "*" as Star, "path with space" as "default*" } from './lib.mjs';
export default '/direct-default';`,
        'entry.mjs': `import { Routes, "Plain" as plain, BASE } from './lib.mjs';
import raw, { table, Through, Marker, Star, 'default*' as tricky } from './via.mjs';
axios.get(Routes.BASE_URL);
axios.get(plain);
axios.get(table.BASE_URL+'/forward');
axios.get(Through+'/via');
axios.get(Marker.BASE_URL);
axios.get(Star.BASE_URL);
axios.get(BASE+'/escaped');
axios.get(raw);
axios.get(tricky+'/special');`,
      };
      const result = consumers(await scanRepo(files, 'entry.mjs', plugin));
      expect(result.map(({ path }) => path)).toEqual([
        '/quoted',
        '/normal',
        '/quoted/forward',
        '/normal/via',
        '/marker',
        '/star',
        '/normal/escaped',
        '/direct-default',
        '/normal/special',
      ]);
    },
  );

  for (const [writer, mutation, expected] of [
    ['mutate.cjs', "const paths = require('./routes.cjs'); paths.BASE_URL='/new';", ['/other']],
    [
      'mutate.mjs',
      "import { paths } from './api.mjs'; mutate(paths);",
      ['/initial/copy', '/other'],
    ],
  ] as const) {
    it.each([JAVASCRIPT_HTTP_PLUGIN, TYPESCRIPT_HTTP_PLUGIN])(
      '$name shares CommonJS mutations across consumers of ' + writer,
      async (plugin) => {
        const files = {
          'routes.cjs': "const BASE_URL='/initial'; module.exports={ BASE_URL };",
          'other/routes.cjs': "const BASE_URL='/other'; module.exports={ BASE_URL };",
          'api.mjs': "export { default as paths, BASE_URL as snapshot } from './routes.cjs';",
          [writer]: mutation,
          'entry.mjs': `import './${writer}';
import { paths, snapshot } from './api.mjs';
import routes from './routes.cjs';
import other from './other/routes.cjs';
axios.get(paths.BASE_URL);
axios.get(routes.BASE_URL+'/direct');
axios.get(snapshot+'/copy');
axios.get(other.BASE_URL);`,
          'caller.cjs': "const p=require('./routes.cjs'); axios.get(p.BASE_URL);",
        };
        for (const repo of [files, Object.fromEntries(Object.entries(files).reverse())]) {
          const result = consumers(await scanRepo(repo, 'entry.mjs', plugin));
          expect(result.map(({ path }) => path)).toEqual(expected);
          expect(consumers(await scanRepo(repo, 'caller.cjs', plugin))).toEqual([]);
        }
      },
    );
  }

  it.each([JAVASCRIPT_HTTP_PLUGIN, TYPESCRIPT_HTTP_PLUGIN])(
    '$name distinguishes writes through raw and grouped require from shadowed bindings',
    async (plugin) => {
      const source = "const BASE_URL='/initial';module.exports={BASE_URL};";
      const files = {
        'raw.cjs': source,
        'called.cjs': source,
        'escaped.cjs': source,
        'comment.cjs': source,
        'alias.cjs': source,
        'grouped.cjs': source,
        'shadowed.cjs': source,
        'local.cjs': source,
        'safe.cjs': source,
        'direct.cjs': `require('./raw.cjs').BASE_URL='/changed';
(require)('./called.cjs').BASE_URL='/changed';
require(/* path */ './comment.cjs').BASE_URL='/changed';
const q=(require)('./alias.cjs'); q.BASE_URL='/changed';`,
        'escaped-writer.cjs': String.raw`req\u0075ire('./escaped.cjs').BASE_URL='/changed';`,
        'writer.cjs': `const changed=(require('./grouped.cjs'));
const paths=require('./shadowed.cjs');
function update(paths) { paths.BASE_URL='/new'; }
update({});
function localLoader(require) { require('./local.cjs').BASE_URL='/changed'; }
changed.BASE_URL='/new';`,
        'reader.cjs': `const same=(require('./safe.cjs'));axios.get(same.BASE_URL);`,
        'entry.mjs': `import './direct.cjs';
import './escaped-writer.cjs';
import './writer.cjs';
import called from './called.cjs';
import escaped from './escaped.cjs';
import commented from './comment.cjs';
import alias from './alias.cjs';
import raw,{BASE_URL as rawCopy} from './raw.cjs';
import grouped from './grouped.cjs';
import shadowed from './shadowed.cjs';
import local from './local.cjs';
axios.get(raw.BASE_URL);
axios.get(called.BASE_URL+'/called');
axios.get(escaped.BASE_URL+'/escaped');
axios.get(commented.BASE_URL+'/comment');
axios.get(alias.BASE_URL+'/alias');
axios.get(rawCopy);
axios.get(grouped.BASE_URL);
axios.get(shadowed.BASE_URL+'/shadowed');
axios.get(local.BASE_URL+'/local');`,
      };
      const result = consumers(await scanRepo(files, 'entry.mjs', plugin));
      expect(result.map(({ path }) => path)).toEqual(['/initial/shadowed', '/initial/local']);
      const read = consumers(await scanRepo(files, 'reader.cjs', plugin));
      expect(read.map(({ path }) => path)).toEqual(['/initial']);
    },
  );

  for (const change of [
    "paths.BASE_URL='/now';",
    "paths.BASE_URL += '/now';",
    "function update(){ paths.BASE_URL='/now' } update();",
    'mutate(paths);',
    'delete paths.BASE_URL;',
  ]) {
    it.each([JAVASCRIPT_HTTP_PLUGIN, TYPESCRIPT_HTTP_PLUGIN])(
      '$name invalidates a named alias while preserving scalar snapshots after ' + change,
      async (plugin) => {
        const files = {
          'lib.js': "const BASE_URL='/initial'; module.exports={ BASE_URL };",
          'api.mjs': "export { default as paths, BASE_URL as snapshot } from './lib.js';",
          'entry.mjs': `import { paths, paths as alias, snapshot } from './api.mjs';
${change}
axios.get(paths.BASE_URL);
axios.get(alias.BASE_URL);
axios.get(snapshot + '/copied');`,
        };
        const result = consumers(await scanRepo(files, 'entry.mjs', plugin));
        expect(result.map(({ path }) => path)).toEqual(['/initial/copied']);
      },
    );
  }

  for (const [use, read] of [
    [
      "import {paths as \\u0070aths, paths as alias} from './api.mjs';paths.BASE_URL='/new'",
      'alias',
    ],
    [
      "const \\u0070aths = require('./lib.cjs');const alias = require('./lib.cjs');paths.BASE_URL='/new'",
      'alias',
    ],
    ["import * as ns from './api.mjs'; ns.paths.BASE_URL='/new'", 'ns.paths'],
    ["import * as ns from './api.mjs'; mutate(ns.paths)", 'ns.paths'],
    ["import * as ns from './api.mjs'; const p=ns.paths; p.BASE_URL='/new'", 'ns.paths'],
    ["import * as ns from './api.mjs'; (ns['paths']).BASE_URL='/new'", 'ns.paths'],
    [
      "import {group as ns} from './via.mjs'; import {paths} from './api.mjs'; ns.paths.BASE_URL='/new'",
      'paths',
    ],
    ["import {group as ns} from './via.mjs'; ns.paths.BASE_URL='/new'", 'ns.paths'],
  ] as const) {
    it.each([JAVASCRIPT_HTTP_PLUGIN, TYPESCRIPT_HTTP_PLUGIN])(
      '$name rejects a stale path after ' + use,
      async (plugin) => {
        const files = {
          'lib.cjs': "const BASE_URL='/initial'; module.exports={ BASE_URL };",
          'api.mjs': "export { default as paths } from './lib.cjs';",
          'via.mjs': "export * as group from './api.mjs';",
          'entry.mjs': use + '; axios.get(' + read + ".BASE_URL); axios.get('/unrelated');",
        };
        const result = consumers(await scanRepo(files, 'entry.mjs', plugin));
        expect(result.map(({ path }) => path)).toEqual(['/unrelated']);
      },
    );
  }

  it.each([JAVASCRIPT_HTTP_PLUGIN, TYPESCRIPT_HTTP_PLUGIN])(
    '$name keeps a copied property of a forwarded namespace',
    async (plugin) => {
      const files = {
        'lib.cjs': "const BASE_URL='/initial'; module.exports={ BASE_URL };",
        'api.mjs': "export { default as paths, BASE_URL as snapshot } from './lib.cjs';",
        'via.mjs': "export * as group from './api.mjs';",
        'entry.mjs':
          "import {group as ns} from './via.mjs'; ns.paths.BASE_URL='/new'; axios.get(ns.snapshot); axios.get(ns.paths.BASE_URL);",
      };
      const result = consumers(await scanRepo(files, 'entry.mjs', plugin));
      expect(result.map(({ path }) => path)).toEqual(['/initial']);
    },
  );

  it('keeps the selected module ahead of a decoy when the second parse fails', async () => {
    const files = {
      'lib.cjs': "const BASE_URL='/initial'; module.exports={ BASE_URL };",
      'api.js': "export { default as paths } from './lib.cjs';",
      'api.ts':
        "import { paths as imported } from './api.js'; export const paths = {BASE_URL:'/own'};",
      'entry.mjs': "import { paths } from './api'; axios.get(paths.BASE_URL);",
    };
    let reads = 0;
    const result = await scanRepoWithParse(files, 'entry.mjs', (parser, source) => {
      if (source === files['api.ts'] && ++reads === 2) return null;
      return parser.parse(source);
    });
    expect(reads).toBe(2);
    expect(consumers(result).map(({ path }) => path)).toEqual(['/own']);
  });

  it.each([JAVASCRIPT_HTTP_PLUGIN, TYPESCRIPT_HTTP_PLUGIN])(
    '$name rejects a different source on the deferred read',
    async (plugin) => {
      const files: Record<string, string> = {
        'lib.cjs': "const BASE_URL='/initial'; module.exports={ BASE_URL };",
        'api.mjs': "export { default as paths } from './lib.cjs';",
        'entry.mjs':
          "import { paths } from './api.mjs'; paths.BASE_URL='/new'; axios.get(paths.BASE_URL);",
      };
      const parser = plugin === JAVASCRIPT_HTTP_PLUGIN ? jsParser : tsParser;
      let reads = 0;
      const context = await plugin.prepareRepo?.({
        repoPath: '/repo',
        files: Object.keys(files),
        parser,
        readFile: (rel) =>
          rel === 'entry.mjs' && ++reads === 3
            ? files[rel].replace("paths.BASE_URL='/new'", "other.BASE_URL='/new'")
            : (files[rel] ?? null),
        parseSource: (grammar, source) => grammar.parse(source),
      });
      const result = plugin.scan(parser.parse(files['entry.mjs']), context, 'entry.mjs');
      expect(reads).toBe(3);
      expect(consumers(result)).toEqual([]);
    },
  );

  it('rechecks only the named consumer of a mutable object and drops it if the parse fails', async () => {
    const files = {
      'lib.js': "const BASE_URL='/initial'; module.exports={ BASE_URL };",
      'api.mjs': "export { default as paths, BASE_URL as snapshot } from './lib.js';",
      'snapshot.mjs': "import { snapshot } from './api.mjs'; axios.get(snapshot);",
      'entry.mjs': "import { paths } from './api.mjs'; axios.get(paths.BASE_URL);",
    };
    const counts = new Map<string, number>();
    const result = await scanRepoWithParse(files, 'entry.mjs', (parser, source) => {
      const count = (counts.get(source) ?? 0) + 1;
      counts.set(source, count);
      if (source === files['entry.mjs'] && count === 2) throw new Error('second parse unavailable');
      return parser.parse(source);
    });
    expect(consumers(result)).toEqual([]);
    expect(Object.values(files).map((source) => counts.get(source))).toEqual([1, 1, 1, 2]);
  });

  it('honors Node module.exports interop without exposing a quoted alias as a loader', async () => {
    const files = {
      'lib.mjs': `export const BASE_URL = '/named';
const value = { BASE_URL: '/object' };
const marker = { BASE_URL: '/marker' };
export { value as 'module.exports', marker as '*require*' };`,
      'forward.mjs':
        "export { \"module.exports\" as 'module.exports', BASE_URL } from './lib.mjs';",
      'barrel.mjs': "export * from './forward.mjs';",
      'ns.mjs': "export * as 'module.exports' from './lib.mjs'; export const BASE_URL = '/decoy';",
      'entry.cjs': `const direct = require('./lib.mjs');
const star = require('./barrel.mjs');
const indirect = require('./ns.mjs');
axios.get(direct.BASE_URL);
axios.get(star.BASE_URL + '/via-star');
axios.get(indirect.BASE_URL);`,
      'entry.mjs': `import { BASE_URL, 'module.exports' as value, '*require*' as marker } from './lib.mjs';
axios.get(BASE_URL);
axios.get(value.BASE_URL + '/direct');
axios.get(marker.BASE_URL);`,
    };
    expect(consumers(await scanRepo(files, 'entry.cjs')).map(({ path }) => path)).toEqual([
      '/object',
      '/object/via-star',
      '/named',
    ]);
    expect(consumers(await scanRepo(files, 'entry.mjs')).map(({ path }) => path)).toEqual([
      '/named',
      '/object/direct',
      '/marker',
    ]);
  });

  it('limits Node named imports to the visible object prefix and preserves parameter initializers', async () => {
    const base = "const BASE_URL = '/private'; ";
    const detections = await scanRepo(
      {
        'a.cjs': base + "const FIRST = '/live'; module.exports = { FIRST, x: 1, BASE_URL };",
        'b.cjs': base + 'module.exports = { f() {}, BASE_URL };',
        'c.cjs': base + "module.exports = { ['key']: BASE_URL, BASE_URL };",
        'd.cjs': base + 'module.exports = { f: () => {}, BASE_URL };',
        'e.cjs':
          base +
          `module.exports = { BASE_URL };
function change(box = module) { var module; box.exports.BASE_URL = '/changed' }
change();`,
        'f.cjs': base + "module['exports'] = { BASE_URL };",
        'g.cjs': base + 'module.exports = ({ BASE_URL });',
        'h.cjs': base + 'module.exports = { BASE_URL: (BASE_URL) };',
        'i.cjs': base + 'module.exports = { default: BASE_URL };',
        'j.mjs': base + 'module.exports = { BASE_URL };',
        'entry.js': `import { FIRST, BASE_URL as a } from './a.cjs';
import { BASE_URL as b } from './b.cjs';
import { BASE_URL as c } from './c.cjs';
import { BASE_URL as d } from './d.cjs';
import { BASE_URL as e } from './e.cjs';
import { BASE_URL as f } from './f.cjs';
import { BASE_URL as g } from './g.cjs';
import { BASE_URL as h } from './h.cjs';
import i from './i.cjs';
import { BASE_URL as j } from './j.mjs';
axios.get(FIRST + '/ok');
axios.get(a + '/a'); axios.get(b + '/b'); axios.get(c + '/c');
axios.get(d + '/d'); axios.get(e + '/e'); axios.get(f + '/f');
axios.get(g + '/g'); axios.get(h + '/h'); axios.get(i + '/i');
axios.get(j + '/j');`,
      },
      'entry.js',
    );
    expect(consumers(detections).map(({ path }) => path)).toEqual(['/live/ok']);
  });

  it('follows Node named exports through comments and quoted keys only where the name is visible', async () => {
    const base = "const v = '/live', BASE_URL = '/api'; ";
    const detections = await scanRepo(
      {
        'after.cjs': base + 'module.exports = { first: v /* comment */, BASE_URL };',
        'line.cjs': base + 'module.exports = { x: v // comment\n, BASE_URL };',
        'key.cjs': base + 'module.exports = { B\\u0041SE_URL: v };',
        'dot.cjs': base + 'module.exports.B\\u0041SE_URL = v;',
        'short.cjs': base + 'module.exports = { v /* comment */, BASE_URL };',
        'quoted.cjs': base + "module.exports = { 'B\\u0041SE_URL': v };",
        'extra.cjs': base + 'module.exports = { x: undefined, BASE_URL };',
        'entry.js': `import { first, BASE_URL as after } from './after.cjs';
import { BASE_URL as line } from './line.cjs';
import { BASE_URL as key } from './key.cjs';
import { BASE_URL as dot } from './dot.cjs';
import { BASE_URL as short } from './short.cjs';
import { BASE_URL as quoted } from './quoted.cjs';
import { BASE_URL as extra } from './extra.cjs';
axios.get(first + '/first');
axios.get(after + '/after');
axios.get(line + '/line');
axios.get(key + '/key');
axios.get(dot + '/dot');
axios.get(short + '/short');
axios.get(quoted + '/quoted');
axios.get(extra + '/extra');`,
      },
      'entry.js',
    );
    expect(consumers(detections).map(({ path }) => path)).toEqual([
      '/live/first',
      '/api/short',
      '/live/quoted',
      '/api/extra',
    ]);
  });

  it('resolves exported value aliases without reading private or erased clients and paths', async () => {
    const detections = await scanRepo(
      {
        'src/hidden.ts': `import ax from 'axios';
        const secret = ax.create();
        const Hidden = { key: '/secret' };
        const Private = { key: '/missing' };
        const HiddenPath = '/hidden';
        export type { secret, Hidden, HiddenPath };`,
        'src/live.ts': `import ax from 'axios';
        const real = ax.create();
        export { real as published };
        export const Paths = { key: '/actual' };
        export const Root = '/service';
        export const Erased = { key: '/erased' };`,
        'src/mixed.ts': `import { Paths as Local, Erased } from './live';
        export { Local as Forwarded };
        export * as endpoints from './live';
        export type { Erased };`,
        'src/entry.ts': `import { secret, Hidden, Private, HiddenPath } from './hidden';
        import { published } from './live';
        import { Erased, Forwarded, endpoints } from './mixed';
        secret.get('/fake');
        published.get(Hidden.key);
        published.get(Private.key);
        published.get(HiddenPath);
        published.get(Erased.key);
        published.get(Forwarded.key);
        published.get(endpoints.Root);
        published.get('/real');`,
      },
      'src/entry.ts',
    );
    expect(
      consumers(detections)
        .map(({ path }) => path)
        .sort(),
    ).toEqual(['/actual', '/real', '/service']);
  });

  it('does NOT trust the spelling `axios` when the file binds that name itself', async () => {
    const detections = await scanRepo(
      {
        'src/shadow.ts': `
          const axios = fakeFactory;
          const api = axios.create();
          export const a = () => api.get('/x');
          export const b = () => axios.get('/y');
        `,
        'src/mock.ts': `
          const axios = { create: () => ({ get: (u: string) => u }) };
          const api = axios.create();
          export const c = () => api.get('/z');
        `,
      },
      'src/shadow.ts',
    );

    // The spelling is the only evidence here, and it is false.
    expect(consumers(detections)).toEqual([]);
    expect(
      consumers(
        await scanRepo(
          {
            'src/mock.ts': `
              const axios = { create: () => ({ get: (u: string) => u }) };
              const api = axios.create();
              export const c = () => api.get('/z');
            `,
          },
          'src/mock.ts',
        ),
      ),
    ).toEqual([]);
  });

  it('resolves a CommonJS require of axios, aliased or not', async () => {
    const cjs = (local: string) => `
      const ${local} = require('axios');
      const api = ${local}.create({ baseURL: '/' });
      export const viaInstance = () => api.get('/instance');
      export const viaModule = () => ${local}.get('/module');
    `;

    for (const local of ['axios', 'ax']) {
      const detections = await scanRepo({ 'src/cjs.ts': cjs(local) }, 'src/cjs.ts');
      expect(consumers(detections).map((d) => d.path)).toEqual(
        expect.arrayContaining(['/instance', '/module']),
      );
    }
  });

  it('resolves the axios module used directly under an import alias', async () => {
    const detections = await scanRepo(
      {
        'src/aliased.ts': `
          import ax from 'axios';
          export const f = () => ax.get('/health');
        `,
      },
      'src/aliased.ts',
    );

    expect(consumers(detections)).toContainEqual(
      expect.objectContaining({ method: 'GET', path: '/health' }),
    );
  });

  it('refuses a name two `export *` barrels both provide', async () => {
    const detections = await scanRepo(
      {
        'src/lib/axios.config.ts': AXIOS_CONFIG,
        'src/api/a.ts': `export const API_ROUTE_PATH = { LINKS: "/links-a" } as const;`,
        'src/api/b.ts': `export const API_ROUTE_PATH = { LINKS: "/links-b" } as const;`,
        'src/api/index.ts': `
          export * from './a';
          export * from './b';
        `,
        'src/api/links.api.ts': `
          import client from '../lib/axios.config';
          import { API_ROUTE_PATH } from './index';
          export const load = () => client.get(API_ROUTE_PATH.LINKS);
        `,
      },
      'src/api/links.api.ts',
    );

    expect(consumers(detections)).toEqual([]);
  });

  it('does NOT bind a Node builtin specifier to a same-named repo file', async () => {
    const detections = await scanRepo(
      {
        'src/lib/http.ts': `
          import axios from 'axios';
          export default axios.create({ baseURL: '/' });
        `,
        'src/api/health.ts': `
          import http from 'http';
          export const ping = () => http.get('http://example.com/health');
        `,
      },
      'src/api/health.ts',
    );

    expect(consumers(detections)).toEqual([]);
  });

  it('measures the pre-pass ceiling in bytes, not UTF-16 code units', async () => {
    // Under 512 Ki code units, over 512 KiB of UTF-8 — the ceiling mirrors the
    // analyzer's byte-size limit, so this file must be skipped.
    const detections = await scanRepo(
      {
        'src/lib/huge.ts': `
          import axios from 'axios';
          // ${'á'.repeat(300_000)}
          export default axios.create({ baseURL: '/' });
        `,
        'src/api/links.api.ts': `
          import client from '../lib/huge';
          export const load = () => client.get('/links');
        `,
      },
      'src/api/links.api.ts',
    );

    expect(consumers(detections)).toEqual([]);
  });
});

describe('resolveJsImport', () => {
  const keys = (...paths: string[]) => new Set(paths);

  it('refuses a tail two different modules claim, across extensions', () => {
    expect(
      resolveJsImport(
        'src/x.ts',
        '@/shared/routes',
        keys('a/shared/routes.ts', 'b/shared/routes.ts'),
      ),
    ).toBeNull();
    expect(
      resolveJsImport(
        'src/x.ts',
        '@/shared/routes',
        keys('a/shared/routes.ts', 'b/shared/routes.tsx'),
      ),
    ).toBeNull();
    expect(
      resolveJsImport(
        'src/x.ts',
        '@/shared/routes',
        keys('a/shared/routes.ts', 'b/shared/routes.js'),
      ),
    ).toBeNull();
    expect(
      resolveJsImport(
        'src/x.ts',
        '@/shared/routes',
        keys('a/shared/routes.ts', 'b/shared/routes/index.ts'),
      ),
    ).toBeNull();
  });

  it('keeps extension precedence when the matches are one module', () => {
    // `x/routes.ts` and `x/routes/index.ts` are two spellings of `x/routes`;
    // Node and tsc both pick the file, so this is precedence, not ambiguity.
    expect(
      resolveJsImport('src/a.ts', '@/x/routes', keys('src/x/routes.ts', 'src/x/routes/index.ts')),
    ).toBe('src/x/routes.ts');
    expect(resolveJsImport('src/a.ts', '@/x/routes', keys('src/x/routes.tsx'))).toBe(
      'src/x/routes.tsx',
    );
  });

  it('never resolves a single-segment bare specifier to a repo file', () => {
    // A bare npm package or Node builtin is not ours to resolve — and this is
    // also the hot path: the unindexed sweep that ran here cost 19.6x on a
    // 4 000-file repo whose only trigger was `import _ from 'lodash'`.
    expect(resolveJsImport('src/a.ts', 'http', keys('src/lib/http.ts'))).toBeNull();
    expect(resolveJsImport('src/a.ts', 'axios', keys('src/lib/axios.ts'))).toBeNull();
    expect(resolveJsImport('src/a.ts', 'lodash', keys('src/lodash.ts'))).toBeNull();
  });

  it('distinguishes Node builtins with subpaths from explicit local paths', () => {
    const paths = keys('src/fs/promises.ts', 'src/node:fs/promises.ts');
    expect(resolveJsImport('src/a.ts', 'fs/promises', paths)).toBeNull();
    expect(resolveJsImport('src/a.ts', 'node:fs/promises', paths)).toBeNull();
    expect(resolveJsImport('src/a.ts', './fs/promises', paths)).toBe('src/fs/promises.ts');
    expect(resolveJsImport('src/a.ts', '@/fs/promises', paths)).toBe('src/fs/promises.ts');
  });

  it('still resolves alias and relative specifiers', () => {
    expect(resolveJsImport('src/a/b.ts', './c', keys('src/a/c.ts'))).toBe('src/a/c.ts');
    expect(resolveJsImport('src/a/b.ts', '@/lib/http', keys('src/lib/http.ts'))).toBe(
      'src/lib/http.ts',
    );
    expect(resolveJsImport('src/a/b.ts', 'lib/http', keys('src/lib/http.ts'))).toBe(
      'src/lib/http.ts',
    );
  });
});

describe('wrapped X.request({ url, method }) detections', () => {
  it('keeps the raw template so mid-path interpolations survive to the normalizer', () => {
    const detections = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(
        jsParser.parse(
          'httpClient.request({ url: `${client}/api/${tenant}/orders`, method: "GET" });',
        ),
      ),
    );
    expect(detections).toHaveLength(1);
    expect(detections[0]?.framework).toBe('request');
    expect(detections[0]?.method).toBe('GET');
    expect(detections[0]?.path).toBe('${client}/api/${tenant}/orders');
  });

  it('emits * when method is present but not a literal', () => {
    const detections = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(
        jsParser.parse('httpClient.request({ url: "/api/orders", method: verb });'),
      ),
    );
    expect(detections).toHaveLength(1);
    expect(detections[0]?.method).toBe('*');
  });

  it('uses the last duplicate method key, matching JS evaluation', () => {
    const dynamicLast = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(
        jsParser.parse("httpClient.request({ url: '/api/orders', method: 'GET', method: verb });"),
      ),
    );
    expect(dynamicLast[0]?.method).toBe('*');
    const literalLast = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(
        jsParser.parse("httpClient.request({ url: '/api/orders', method: verb, method: 'POST' });"),
      ),
    );
    expect(literalLast[0]?.method).toBe('POST');
  });

  it('defaults to GET only when method/type is absent', () => {
    const detections = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(jsParser.parse('httpClient.request({ url: "/api/orders" });')),
    );
    expect(detections).toHaveLength(1);
    expect(detections[0]?.method).toBe('GET');
  });

  it('drops a static relative url at scan time', () => {
    const detections = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(
        jsParser.parse("httpClient.request({ url: 'api/orders', method: 'GET' });"),
      ),
    );
    expect(detections).toHaveLength(0);
  });

  it('does not treat cy.request or queue.request as HTTP consumers', () => {
    const detections = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(
        jsParser.parse(`
cy.request({ url: '/api/v1/orders', method: 'GET' });
queue.request({ url: '/admin', method: 'DELETE' });
`),
      ),
    );
    expect(detections).toHaveLength(0);
  });

  it('ignores a config object that is not the first request argument', () => {
    const detections = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(
        jsParser.parse("httpClient.request('/actual', { url: '/metadata', method: 'GET' });"),
      ),
    );
    expect(detections).toHaveLength(0);
  });

  it('admits $http by spelling but not a bare api without axios proof', () => {
    const detections = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(
        jsParser.parse(`
$http.request({ url: '/api/orders', method: 'GET' });
api.request({ url: '/api/users', method: 'POST' });
`),
      ),
    );
    expect(detections).toEqual([
      expect.objectContaining({ method: 'GET', path: '/api/orders', framework: 'request' }),
    ]);
  });

  it('reads quoted method/type keys and type: as the verb', () => {
    const quoted = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(
        jsParser.parse('httpClient.request({ url: "/api/orders", "method": "POST" });'),
      ),
    );
    expect(quoted[0]?.method).toBe('POST');
    const typed = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(
        jsParser.parse("httpClient.request({ url: '/api/items', type: 'PUT' });"),
      ),
    );
    expect(typed[0]?.method).toBe('PUT');
  });

  it('emits * when method may arrive via object spread', () => {
    const detections = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(
        jsParser.parse('httpClient.request({ url: "/api/orders", ...config });'),
      ),
    );
    expect(detections).toHaveLength(1);
    expect(detections[0]?.method).toBe('*');
  });

  it('keeps static absolute wrapped-request urls for host stripping', () => {
    const detections = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(
        jsParser.parse("httpClient.request({ url: 'https://host/api/x', method: 'GET' });"),
      ),
    );
    expect(detections).toHaveLength(1);
    expect(detections[0]?.path).toBe('https://host/api/x');
  });

  it('admits axios.create instances calling .request', async () => {
    const detections = consumers(
      await scanRepo(
        {
          'src/lib/client.ts': `
            import axios from 'axios';
            export const api = axios.create({ baseURL: '/' });
          `,
          'src/api/orders.ts': `
            import { api } from '../lib/client';
            export const create = () => api.request({ url: '/api/orders', method: 'POST' });
          `,
        },
        'src/api/orders.ts',
      ),
    );
    expect(detections).toContainEqual(
      expect.objectContaining({ role: 'consumer', method: 'POST', path: '/api/orders' }),
    );
  });

  it('admits member-verb calls with a gateway-prefixed template', async () => {
    const detections = consumers(
      await scanRepo(
        {
          'src/lib/client.ts': `
            import axios from 'axios';
            export default axios.create({ baseURL: '/' });
          `,
          'src/api/users.ts': `
            import api from '../lib/client';
            export const list = (gateway: string) => api.get(\`\${gateway}/api/v1/users\`);
            export const bare = (id: string) => api.get(\`\${id}\`);
            export const glue = (c: string) => api.get(\`\${c}api/x\`);
          `,
        },
        'src/api/users.ts',
      ),
    );
    expect(detections.map((d) => d.path)).toEqual(['${gateway}/api/v1/users']);
  });

  it('trims whitespace-prefixed absolute paths at scan time', () => {
    const detections = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(
        jsParser.parse("httpClient.request({ url: ' /api/orders', method: 'GET' });"),
      ),
    );
    expect(detections).toHaveLength(1);
    expect(detections[0]?.path).toBe('/api/orders');
  });

  it('emits * for interpolated method templates and shorthand method keys', () => {
    const interpolated = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(
        jsParser.parse('httpClient.request({ url: "/api/orders", method: `${verb}` });'),
      ),
    );
    expect(interpolated[0]?.method).toBe('*');
    const shorthand = consumers(
      JAVASCRIPT_HTTP_PLUGIN.scan(
        jsParser.parse("httpClient.request({ url: '/api/orders', method });"),
      ),
    );
    expect(shorthand[0]?.method).toBe('*');
  });
});
