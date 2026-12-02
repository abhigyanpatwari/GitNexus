/**
 * The path a URL base constant holds: what the per-file context reads from a
 * `${name}` that opens a request URL, what a module exports for the calls that
 * import one, and how an imported base is resolved after parsing.
 */
import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import JavaScript from 'tree-sitter-javascript';
import TypeScript from 'tree-sitter-typescript';
import { createFetchWrapperContext } from '../../src/core/ingestion/route-extractors/fetch-wrapper.js';
import {
  resolveFetchUrlBases,
  urlBaseName,
  withUrlBasePath,
  type FetchUrlBase,
  type FetchUrlConstant,
} from '../../src/core/ingestion/route-extractors/fetch-url-base.js';
import { normalizeFetchURL } from '../../src/core/ingestion/route-extractors/nextjs.js';
import { extractParsedFile } from '../../src/core/ingestion/scope-extractor-bridge.js';
import {
  typescriptProvider,
  javascriptProvider,
} from '../../src/core/ingestion/languages/typescript.js';

const grammars = [
  ['JavaScript', JavaScript, javascriptProvider, 'client.js'],
  ['TypeScript', TypeScript.typescript, typescriptProvider, 'client.ts'],
  ['TSX', TypeScript.tsx, typescriptProvider, 'client.tsx'],
] as const;

function harness(
  grammar: (typeof grammars)[number][1],
  provider: (typeof grammars)[number][2],
  filePath: string,
) {
  const parser = new Parser();
  parser.setLanguage(grammar);
  const context = (source: string, lineOffset = 0) => {
    const fullSource = '\n'.repeat(lineOffset) + source;
    const tree = parser.parse(source);
    const parsedFile = extractParsedFile(
      provider,
      fullSource,
      filePath,
      undefined,
      parser.parse(fullSource),
    )!;
    return { tree, context: createFetchWrapperContext(tree, parsedFile, lineOffset) };
  };
  /** The base of the URL the last `request(…)` call of the source is given. */
  const baseOf = (source: string, lineOffset = 0): FetchUrlBase | undefined => {
    const { tree, context: ctx } = context(source, lineOffset);
    const call = tree.rootNode
      .descendantsOfType('call_expression')
      .filter((node) => node.childForFieldName('function')?.text === 'request')
      .at(-1);
    return ctx.urlBase(call?.childForFieldName('arguments')?.namedChildren[0]);
  };
  return { context, baseOf };
}

const path = (value: string): FetchUrlBase => ({ kind: 'path', path: value });
const use = 'request(`${API}/users`);';

for (const [name, grammar, provider, filePath] of grammars) {
  describe(`${name}: the path of a URL base`, () => {
    const { context, baseOf } = harness(grammar, provider, filePath);

    it.each([
      { label: 'a path', declaration: `const API = '/api';`, expected: '/api' },
      { label: 'a nested path', declaration: `const API = "/api/v1";`, expected: '/api/v1' },
      { label: 'a trailing slash', declaration: `const API = '/api/';`, expected: '/api' },
      {
        label: 'several trailing slashes',
        declaration: `const API = '/api///';`,
        expected: '/api',
      },
      {
        label: 'a template without parts',
        declaration: 'const API = `/api`;',
        expected: '/api',
      },
      {
        label: 'a default after an environment read',
        declaration: `const API = process.env.API_URL || '/api';`,
        expected: '/api',
      },
      {
        label: 'a default after a nullish read',
        declaration: `const API = import.meta.env.VITE_API ?? '/api';`,
        expected: '/api',
      },
      {
        label: 'a default after two environment reads',
        declaration: `const API = process.env.API_URL || import.meta.env.VITE_API || '/api';`,
        expected: '/api',
      },
      {
        label: 'a default after a subscript read',
        declaration: `const API = process.env['API_URL'] ?? '/api';`,
        expected: '/api',
      },
      {
        label: 'a default after an empty string',
        declaration: `const API = '' || '/api';`,
        expected: '/api',
      },
      {
        label: 'a static left side of ||',
        declaration: `const API = '/v2' || '/api';`,
        expected: '/v2',
      },
      {
        label: 'a static left side of ??',
        declaration: `const API = '/v2' ?? '/api';`,
        expected: '/v2',
      },
      {
        label: 'a loopback URL',
        declaration: `const API = 'http://localhost:3001/api';`,
        expected: '/api',
      },
      {
        label: 'a loopback address',
        declaration: `const API = 'http://127.0.0.1:8080/api/v1/';`,
        expected: '/api/v1',
      },
      {
        label: 'an IPv6 loopback',
        declaration: `const API = 'http://[::1]:8080/api';`,
        expected: '/api',
      },
      {
        label: 'a loopback default',
        declaration: `const API = process.env.API_URL || 'http://localhost:3001/api';`,
        expected: '/api',
      },
      {
        label: 'an origin read at run time',
        declaration: 'const API = `${window.location.origin}/api/v1`;',
        expected: '/api/v1',
      },
      {
        label: 'an origin concatenated',
        declaration: `const API = location.origin + '/api';`,
        expected: '/api',
      },
      {
        label: 'another constant',
        declaration: `const ROOT = '/api';\nconst API = ROOT;`,
        expected: '/api',
      },
      {
        label: 'a concatenation of constants',
        declaration: `const ROOT = '/api';\nconst API = ROOT + '/v1';`,
        expected: '/api/v1',
      },
      {
        label: 'a template over a constant',
        declaration: "const ROOT = '/api';\nconst API = `${ROOT}/v1`;",
        expected: '/api/v1',
      },
      {
        label: 'an empty constant before the path',
        declaration: "const HOST = '';\nconst API = `${HOST}/api/v1`;",
        expected: '/api/v1',
      },
      {
        label: 'a parenthesized value',
        declaration: `const API = ('/api');`,
        expected: '/api',
      },
      {
        label: 'an origin held in a global name',
        declaration: 'const API = `${origin}/api`;',
        expected: '/api',
      },
      {
        label: 'an origin held in a local',
        declaration: 'const host = getHost();\nconst API = `${host}/api`;',
        expected: '/api',
      },
      {
        label: 'an origin in two parts',
        declaration: 'const API = `${host}${port}/api`;',
        expected: '/api',
      },
      {
        label: 'an upper-case loopback host',
        declaration: `const API = 'HTTP://LOCALHOST:3001/api';`,
        expected: '/api',
      },
      { label: 'a let never assigned again', declaration: `let API = '/api';`, expected: '/api' },
      { label: 'a var never assigned again', declaration: `var API = '/api';`, expected: '/api' },
    ])('reads $label', ({ declaration, expected }) => {
      expect(baseOf(`${declaration}\n${use}`)).toEqual(path(expected));
    });

    it.each([
      { label: 'an origin alone', declaration: `const API = 'http://localhost:3001';` },
      { label: 'an origin with a slash', declaration: `const API = 'http://localhost:3001/';` },
      { label: 'an empty string', declaration: `const API = '';` },
      { label: 'a root path', declaration: `const API = '/';` },
      { label: 'a named host', declaration: `const API = 'https://api.example.com/v1';` },
      {
        label: 'a protocol-relative named host',
        declaration: `const API = '//cdn.example.com/v1';`,
      },
      { label: 'a URL with credentials', declaration: `const API = 'http://u:p@localhost/api';` },
      { label: 'a relative value', declaration: `const API = 'api';` },
      { label: 'a query string', declaration: `const API = '/api?v=1';` },
      { label: 'a fragment', declaration: `const API = '/api#top';` },
      { label: 'an escape', declaration: `const API = '/a\\u0070i';` },
      { label: 'a template-like string', declaration: "const API = '/${version}';" },
      { label: 'a space in the path', declaration: `const API = '/my api';` },
      { label: 'a conditional', declaration: `const API = dev ? '/dev' : '/api';` },
      { label: 'a call', declaration: `const API = getBase();` },
      { label: 'a member', declaration: `const API = config.api;` },
      { label: 'a number', declaration: `const API = 42;` },
      { label: 'an origin with no slash after', declaration: 'const API = `${origin}api`;' },
      { label: 'a host inside the template', declaration: 'const API = `${proto}//host/api`;' },
      { label: 'a scheme built from parts', declaration: 'const API = `${proto}://${host}/api`;' },
      { label: 'a part that is not static', declaration: 'const API = `/api/${version}`;' },
      { label: 'a tail that is not static', declaration: `const API = '/api' + version;` },
      { label: 'a subtraction', declaration: `const API = '/api' - 1;` },
      { label: 'a subtraction of strings', declaration: `const API = '/api' - '/v1';` },
      { label: 'a template escape', declaration: 'const API = `/api\\u002Fv1`;' },
      {
        label: 'a part assigned again',
        declaration: "let ROOT = '/api';\nROOT = '/v2';\nconst API = ROOT + '/v1';",
      },
      {
        label: 'a template over a part assigned again',
        declaration: "let ROOT = '/api';\nROOT = '/v2';\nconst API = `${ROOT}/v1`;",
      },
      { label: 'an origin after the path', declaration: 'const API = `/api${suffix}`;' },
      {
        label: 'a later part that is not static',
        declaration: 'const API = `${origin}/api/${version}`;',
      },
      { label: 'a default after a member', declaration: `const API = config.api ?? '/api';` },
      { label: 'a default after a call', declaration: `const API = getBase() || '/api';` },
      { label: 'a default after a global name', declaration: `const API = apiBase || '/api';` },
      {
        label: 'a default after a call on the environment',
        declaration: `const API = process.env.API_URL.trim() || '/api';`,
      },
      {
        label: 'a default after an environment read and a call',
        declaration: `const API = process.env.API_URL || getBase() || '/api';`,
      },
      {
        label: 'a default after arithmetic on the environment',
        declaration: `const API = (process.env.A - process.env.B) || '/api';`,
      },
      {
        label: 'a default after an imported name',
        declaration: "import { ENV } from './env';\nconst API = ENV || '/api';",
      },
      {
        label: 'a default after a part assigned again',
        declaration: "let ENV = '';\nENV = next();\nconst API = ENV || '/api';",
      },
      { label: 'a let assigned again', declaration: `let API = '/api';\nAPI = '/v2';` },
      { label: 'a let appended to', declaration: `let API = '/api';\nAPI += '/v2';` },
      { label: 'two var declarations', declaration: `var API = '/api';\nvar API = '/v2';` },
      { label: 'a destructured binding', declaration: `const { API } = { API: '/api' };` },
      { label: 'no declaration', declaration: '' },
      { label: 'constants that name each other', declaration: `const A = API;\nconst API = A;` },
      { label: 'vars that name each other', declaration: `var A = API;\nvar API = A;` },
      { label: 'an empty string before ??', declaration: `const API = '' ?? '/api';` },
    ])('declines $label', ({ declaration }) => {
      expect(baseOf(`${declaration}\n${use}`)).toBeUndefined();
    });

    it.each([
      { label: 'two leading substitutions', url: '`${HOST}${API}/users`' },
      { label: 'no slash after the base', url: '`${API}users`' },
      { label: 'a double slash after the base', url: '`${API}//users`' },
      { label: 'text before the base', url: '`/v1${API}/users`' },
      { label: 'a member base', url: '`${config.API}/users`' },
      { label: 'a call base', url: '`${API()}/users`' },
      { label: 'a base inside an expression', url: '`${API + suffix}/users`' },
      { label: 'a brace inside the substitution', url: '`${/* } */ API}/users`' },
      { label: 'a string URL', url: `'/api/users'` },
      { label: 'a concatenation', url: `API + '/users'` },
    ])('declines $label', ({ url }) => {
      expect(baseOf(`const API = '/api';\nconst HOST = '';\nrequest(${url});`)).toBeUndefined();
    });

    it('reads the base from a comment-wrapped or parenthesized name', () => {
      expect(baseOf("const API = '/api';\nrequest(`${(API)}/users`);")).toEqual(path('/api'));
      expect(baseOf("const API = '/api';\nrequest(`${ API }/users`);")).toEqual(path('/api'));
    });

    it('takes a parameter that opens the value for an origin', () => {
      expect(
        baseOf(
          'function load(host) { const API = `${host}/api`; return request(`${API}/users`); }',
        ),
      ).toEqual(path('/api'));
    });

    it('reads a base declared after the function that uses it', () => {
      expect(
        baseOf("function load() { return request(`${API}/users`); }\nconst API = '/api';"),
      ).toEqual(path('/api'));
    });

    it('reads a base declared after a request made in an instance field', () => {
      // The initializer runs at construction, after the module body.
      const source = "class Client { users = request(`${API}/users`); }\nconst API = '/api';";
      expect(baseOf(source)).toEqual(path('/api'));
      expect(
        context(source)
          .context.calls()
          .map((call) => call.urlBase),
      ).toEqual([path('/api')]);
    });

    it('declines a base declared after a request made in a static field', () => {
      // A static initializer runs with the class declaration, before the base.
      const source =
        "class Client { static users = request(`${API}/users`); }\nconst API = '/api';";
      expect(baseOf(source)).toBeUndefined();
      expect(
        context(source)
          .context.calls()
          .map((call) => call.urlBase),
      ).toEqual([undefined]);
    });

    it('declines a base read before its declaration runs', () => {
      expect(baseOf("request(`${API}/users`);\nconst API = '/api';")).toBeUndefined();
    });

    it('follows the binding in scope, not the name', () => {
      const outer = `const API = '/api';`;
      expect(
        baseOf(`${outer}\nfunction load(API) { return request(\`\${API}/users\`); }`),
      ).toBeUndefined();
      expect(
        baseOf(
          `${outer}\nfunction load() { const API = '/inner'; return request(\`\${API}/users\`); }`,
        ),
      ).toEqual(path('/inner'));
      expect(
        baseOf(
          `${outer}\nfunction load() { let API = '/inner'; API = next(); return request(\`\${API}/users\`); }`,
        ),
      ).toBeUndefined();
      expect(
        baseOf(
          `${outer}\nfunction other() { const API = '/inner'; }\nfunction load() { return request(\`\${API}/users\`); }`,
        ),
      ).toEqual(path('/api'));
    });

    it('keeps the base when the file is embedded at an offset', () => {
      expect(baseOf(`const API = '/api';\n${use}`, 12)).toEqual(path('/api'));
    });

    it.each([
      {
        label: 'a named import',
        statement: `import { API } from './constants';`,
        expected: { kind: 'import', specifier: './constants', importedName: 'API' },
      },
      {
        label: 'a renamed import',
        statement: `import { API_BASE as API } from '@/utils/constants';`,
        expected: { kind: 'import', specifier: '@/utils/constants', importedName: 'API_BASE' },
      },
      {
        label: 'a default import',
        statement: `import API from './constants';`,
        expected: { kind: 'import', specifier: './constants', importedName: 'default' },
      },
    ])('leaves $label to be resolved after parsing', ({ statement, expected }) => {
      expect(baseOf(`${statement}\n${use}`)).toEqual(expected);
    });

    it('declines a name two imports declare', () => {
      expect(
        baseOf(`import { API } from './a';\nimport { API } from './b';\n${use}`),
      ).toBeUndefined();
    });

    it('declines an imported name that a local binding shadows', () => {
      expect(
        baseOf(
          `import { API } from './constants';\nfunction load(API) { return request(\`\${API}/users\`); }`,
        ),
      ).toBeUndefined();
    });

    it('declines a member of a namespace import', () => {
      expect(
        baseOf("import * as constants from './constants';\nrequest(`${constants.API}/users`);"),
      ).toBeUndefined();
    });

    it('does not take an imported binding for an origin inside a base', () => {
      const source = "import { ROOT } from './root';\nexport const API = `${ROOT}/v1`;\n" + use;
      expect(baseOf(source)).toBeUndefined();
      expect(context(source).context.urlConstants()).toEqual([]);
    });

    it('lists the exported bases that carry a path', () => {
      const { context: ctx } = context(
        [
          `export const API_BASE = process.env.API_URL || '/api';`,
          `const internal = '/internal';`,
          `const V1 = \`\${API_BASE}/v1\`;`,
          `export { V1 as API_V1 };`,
          `export const ORIGIN = 'http://localhost:3001';`,
          `export const REMOTE = 'https://api.example.com/v1';`,
          `export let changing = '/a';`,
          `changing = '/b';`,
          `export const version = 3;`,
          `export function load() { return request(\`\${internal}/users\`); }`,
          `export default API_BASE;`,
        ].join('\n'),
      );
      expect(
        ctx
          .urlConstants()
          .map((constant) => [constant.exportedNames.slice().sort().join(','), constant.path])
          .sort(),
      ).toEqual([
        ['API_BASE,default', '/api'],
        ['API_V1', '/api/v1'],
      ]);
      expect(ctx.urlConstants().every((constant) => constant.filePath === filePath)).toBe(true);
    });

    it('lists a base exported as a default value', () => {
      const { context: ctx } = context(`export default process.env.API_URL || '/api';`);
      expect(ctx.urlConstants()).toEqual([{ filePath, exportedNames: ['default'], path: '/api' }]);
      // A barrel that forwards the default export stops at this module.
      expect(ctx.reexports()).toContainEqual({ filePath, exportedName: 'default' });
    });

    it.each([
      { label: 'a default value that holds no path', source: `export default getBase();` },
      { label: 'a default object', source: `export default { api: '/api' };` },
      { label: 'a default named host', source: `export default 'https://api.example.com/v1';` },
      { label: 'a default arrow function', source: `export default () => '/api';` },
    ])('lists nothing for $label', ({ source }) => {
      const { context: ctx } = context(source);
      expect(ctx.urlConstants()).toEqual([]);
      expect(ctx.reexports()).toEqual([]);
    });

    it('records the base on each candidate call', () => {
      const { context: ctx } = context(
        [
          `import { REMOTE } from './remote';`,
          `const API = '/api';`,
          `function get(url) { return fetch(url); }`,
          `get(\`\${API}/users\`);`,
          `get(\`\${REMOTE}/orders\`);`,
          `get('/api/health');`,
          `get(\`/api/items/\${id}\`);`,
        ].join('\n'),
      );
      expect(ctx.calls().map((call) => [call.fetchURL, call.urlBase])).toEqual([
        ['${API}/users', path('/api')],
        ['${REMOTE}/orders', { kind: 'import', specifier: './remote', importedName: 'REMOTE' }],
        ['/api/health', undefined],
        ['/api/items/${id}', undefined],
      ]);
    });
  });
}

describe('TypeScript: the path of a URL base', () => {
  const { baseOf, context } = harness(TypeScript.typescript, typescriptProvider, 'client.ts');

  it.each([
    { label: 'an asserted name', url: '`${API as string}/users`' },
    { label: 'a non-null name', url: '`${API!}/users`' },
    { label: 'a satisfies check', url: '`${API satisfies string}/users`' },
  ])('reads the base through $label', ({ url }) => {
    expect(baseOf(`const API = '/api';\nrequest(${url});`)).toEqual(path('/api'));
  });

  it.each([
    { label: 'a typed declaration', declaration: `const API: string = '/api';` },
    { label: 'an asserted value', declaration: `const API = '/api' as const;` },
    { label: 'a satisfies value', declaration: `const API = '/api' satisfies string;` },
    {
      label: 'an asserted environment read',
      declaration: `const API = (process.env.API as string) || '/api';`,
    },
  ])('reads $label', ({ declaration }) => {
    expect(baseOf(`${declaration}\n${use}`)).toEqual(path('/api'));
  });

  it('declines a type-only import', () => {
    expect(baseOf(`import type { API } from './constants';\n${use}`)).toBeUndefined();
    expect(baseOf(`import { type API } from './constants';\n${use}`)).toBeUndefined();
  });

  it('reads an exported constant with a type annotation', () => {
    expect(context(`export const API: string = '/api';`).context.urlConstants()).toEqual([
      { filePath: 'client.ts', exportedNames: ['API'], path: '/api' },
    ]);
  });
});

describe('urlBaseName', () => {
  const parser = new Parser();
  parser.setLanguage(TypeScript.typescript);
  const nameOf = (url: string) =>
    urlBaseName(
      parser.parse(`request(${url});`).rootNode.descendantsOfType('arguments')[0].namedChildren[0],
    )?.text;

  it('names the identifier that opens the template', () => {
    expect(nameOf('`${API}/users`')).toBe('API');
    expect(nameOf('`${(API as string)!}/users/${id}`')).toBe('API');
  });

  it.each([
    { label: 'a member', url: '`${config.API}/users`' },
    { label: 'a call', url: '`${API()}/users`' },
    { label: 'a string', url: "'/api/users'" },
    { label: 'an identifier', url: 'API' },
    { label: 'a template without a base', url: '`/users/${id}`' },
  ])('names nothing for $label', ({ url }) => {
    expect(nameOf(url)).toBeUndefined();
  });
});

describe('withUrlBasePath', () => {
  it.each([
    { label: 'a bare template', url: '${API}/users', expected: '/api/users' },
    { label: 'a quoted template', url: '`${API}/users`', expected: '`/api/users`' },
    {
      label: 'later interpolations',
      url: '`${API}/users/${id}?page=${page}`',
      expected: '`/api/users/${id}?page=${page}`',
    },
    { label: 'spaces in the substitution', url: '${ API }/users', expected: '/api/users' },
  ])('splices the path into $label', ({ url, expected }) => {
    expect(withUrlBasePath(url, '/api')).toBe(expected);
  });

  it.each([
    { label: 'a literal path', url: '/users' },
    { label: 'a quoted literal path', url: '`/users`' },
    { label: 'an interpolation that is not leading', url: '/users/${id}/posts' },
    { label: 'a base not followed by a slash', url: '${API}users' },
    { label: 'a second substitution', url: '${HOST}${API}/users' },
    { label: 'an unclosed substitution', url: '${API/users' },
    { label: 'an empty URL', url: '' },
  ])('leaves $label alone', ({ url }) => {
    expect(withUrlBasePath(url, '/api')).toBeUndefined();
  });

  it('gives a URL the normalizer reads as the full path', () => {
    expect(normalizeFetchURL('`${API}/users/${id}`')).toBe('/users/[param]');
    expect(normalizeFetchURL(withUrlBasePath('`${API}/users/${id}`', '/api')!)).toBe(
      '/api/users/[param]',
    );
  });
});

describe('resolveFetchUrlBases', () => {
  const imported = (specifier: string, importedName = 'API'): FetchUrlBase => ({
    kind: 'import',
    specifier,
    importedName,
  });
  const constant = (
    filePath: string,
    path: string,
    ...exportedNames: string[]
  ): FetchUrlConstant => ({
    filePath,
    exportedNames,
    path,
  });
  /** `./name` resolves to `name.ts`, like a relative import without barrels. */
  const relative = (_from: string, specifier: string, importedName: string) =>
    specifier.startsWith('./') ? { filePath: `${specifier.slice(2)}.ts`, importedName } : undefined;

  it('replaces an imported base by the path its module exports', () => {
    const calls = [
      { filePath: 'a.ts', fetchURL: '${API}/users', urlBase: imported('./constants') },
      { filePath: 'b.ts', fetchURL: '${API}/orders', urlBase: imported('./constants', 'default') },
    ];
    expect(
      resolveFetchUrlBases(calls, [constant('constants.ts', '/api', 'API', 'default')], relative),
    ).toEqual([
      { filePath: 'a.ts', fetchURL: '${API}/users', urlBase: path('/api') },
      { filePath: 'b.ts', fetchURL: '${API}/orders', urlBase: path('/api') },
    ]);
  });

  it.each([
    { label: 'an unresolved module', base: imported('some-package') },
    { label: 'a module that exports no base', base: imported('./other') },
    { label: 'another export of the module', base: imported('./constants', 'OTHER') },
  ])('drops $label', ({ base }) => {
    const [call] = resolveFetchUrlBases(
      [{ filePath: 'a.ts', fetchURL: '${API}/users', urlBase: base }],
      [constant('constants.ts', '/api', 'API')],
      relative,
    );
    expect(call).toEqual({ filePath: 'a.ts', fetchURL: '${API}/users' });
    expect('urlBase' in call).toBe(false);
  });

  it('drops a name two declarations of one module export with different paths', () => {
    const calls = [
      { filePath: 'a.ts', fetchURL: '${API}/users', urlBase: imported('./constants') },
    ];
    const twice = [constant('constants.ts', '/api', 'API'), constant('constants.ts', '/v2', 'API')];
    expect(resolveFetchUrlBases(calls, twice, relative)[0].urlBase).toBeUndefined();
    const same = [constant('constants.ts', '/api', 'API'), constant('constants.ts', '/api', 'API')];
    expect(resolveFetchUrlBases(calls, same, relative)[0].urlBase).toEqual(path('/api'));
  });

  it('keeps a base already read in its file and a call without one', () => {
    const calls = [
      { filePath: 'a.ts', fetchURL: '${API}/users', urlBase: path('/local') },
      { filePath: 'a.ts', fetchURL: '/health' },
      { filePath: 'a.ts', fetchURL: '${API}/orders', urlBase: imported('./constants') },
    ];
    const resolved = resolveFetchUrlBases(
      calls,
      [constant('constants.ts', '/api', 'API')],
      relative,
    );
    expect(resolved[0]).toBe(calls[0]);
    expect(resolved[1]).toBe(calls[1]);
    expect(resolved[2].urlBase).toEqual(path('/api'));
  });

  it('returns the calls untouched when none imports its base', () => {
    const calls = [{ filePath: 'a.ts', fetchURL: '${API}/users', urlBase: path('/api') }];
    let resolutions = 0;
    const counting = (from: string, specifier: string, name: string) => {
      resolutions++;
      return relative(from, specifier, name);
    };
    expect(resolveFetchUrlBases(calls, [constant('constants.ts', '/api', 'API')], counting)).toBe(
      calls,
    );
    expect(resolutions).toBe(0);
  });

  it('resolves no import when no module exports a base', () => {
    let resolutions = 0;
    const counting = (from: string, specifier: string, name: string) => {
      resolutions++;
      return relative(from, specifier, name);
    };
    const calls = [
      { filePath: 'a.ts', fetchURL: '${API}/users', urlBase: imported('./constants') },
    ];
    expect(resolveFetchUrlBases(calls, [], counting)[0].urlBase).toBeUndefined();
    expect(resolutions).toBe(0);
  });

  it.each([{ sites: 10 }, { sites: 100 }, { sites: 1000 }])(
    'resolves each import statement once across $sites call sites',
    ({ sites }) => {
      let resolutions = 0;
      const counting = (from: string, specifier: string, name: string) => {
        resolutions++;
        return relative(from, specifier, name);
      };
      // Every file imports the same base and requests through it `sites` times.
      const files = 5;
      const calls = Array.from({ length: files * sites }, (_, index) => ({
        filePath: `client-${index % files}.ts`,
        fetchURL: `\${API}/users/${index}`,
        urlBase: imported('./constants'),
      }));
      const resolved = resolveFetchUrlBases(
        calls,
        [constant('constants.ts', '/api', 'API')],
        counting,
      );
      expect(resolved.every((call) => call.urlBase?.kind === 'path')).toBe(true);
      expect(resolutions).toBe(files);
    },
  );
});
