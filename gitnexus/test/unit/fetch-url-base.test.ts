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
      {
        label: 'a part that ends with a slash',
        declaration: "const ROOT = '/api/';\nconst API = `${ROOT}v1`;",
        expected: '/api/v1',
      },
      {
        label: 'a port written as a number',
        declaration: 'const PORT = 3001;\nconst API = `http://localhost:${PORT}/api`;',
        expected: '/api',
      },
      {
        label: 'a call of a global',
        declaration: `const API = getOrigin() + '/api';`,
        expected: '/api',
      },
      {
        label: 'a call given a key',
        declaration: "const API = `${readEnv('API_HOST')}/api`;",
        expected: '/api',
      },
      {
        label: 'a conditional between globals',
        declaration:
          "const API = (typeof window === 'undefined' ? '' : window.location.origin) + '/api';",
        expected: '/api',
      },
      {
        label: 'a keyed member of an environment alias',
        declaration: "const env = process.env;\nconst API = `${env['HOST']}/api`;",
        expected: '/api',
      },
      {
        label: 'a nested member of an alias',
        declaration: 'const settings = window.settings;\nconst API = `${settings.api.origin}/api`;',
        expected: '/api',
      },
      {
        label: 'an element of an alias',
        declaration: 'const hosts = window.hosts;\nconst API = `${hosts[0]}/api`;',
        expected: '/api',
      },
      {
        label: 'a Vite variable that ends in BASE_URL',
        declaration: "const API = import.meta.env.VITE_BASE_URL || '/api';",
        expected: '/api',
      },
      {
        label: 'an https loopback URL',
        declaration: "const API = 'https://localhost:3443/api';",
        expected: '/api',
      },
      {
        label: 'a member of a URL of this module',
        declaration: 'const API = `${new URL(import.meta.url).origin}/api`;',
        expected: '/api',
      },
      {
        label: 'a member of a new URL',
        declaration: 'const API = `${new URL(location.href).origin}/api`;',
        expected: '/api',
      },
      {
        label: 'a guarded global',
        declaration: "const API = (window.config && window.config.origin) + '/api';",
        expected: '/api',
      },
      {
        label: 'an environment read beside another write',
        declaration: "config.ready = true;\nconst API = process.env.API_URL || '/api';",
        expected: '/api',
      },
      {
        label: 'a default beside a write to a local process',
        declaration:
          "function setEnv(process) { process.env.OTHER = 'x'; }\nconst API = process.env.API_URL || '/api';",
        expected: '/api',
      },
      {
        label: 'the value of an assignment',
        declaration: "let previous;\nconst API = (previous = '/api');",
        expected: '/api',
      },
      {
        label: 'an environment read on several lines',
        declaration: "const API = process\n  .env\n  .API_URL || '/api';",
        expected: '/api',
      },
      {
        label: 'an environment read with spaces',
        declaration: "const API = process . env . API_URL || '/api';",
        expected: '/api',
      },
      {
        label: 'an optional environment read',
        declaration: "const API = process?.env?.API_URL ?? '/api';",
        expected: '/api',
      },
      {
        label: 'BASE_URL of the process environment',
        declaration: "const API = process.env.BASE_URL || '/api';",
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
        declaration: `const API = 'http://127.0.0.1:8080/api/v1';`,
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
      {
        label: 'a segment that starts with a dot',
        declaration: `const API = '/.well-known/api';`,
        expected: '/.well-known/api',
      },
      {
        label: 'dots inside a segment',
        declaration: `const API = '/api/v1.2';`,
        expected: '/api/v1.2',
      },
      {
        label: 'a segment of three dots',
        declaration: `const API = '/api/...';`,
        expected: '/api/...',
      },
      {
        label: 'a member of a call result',
        declaration: 'const config = loadConfig();\nconst API = `${config.host}/api`;',
        expected: '/api',
      },
      {
        label: 'a member of an environment alias',
        declaration: 'const env = process.env;\nconst API = `${env.HOST}/api`;',
        expected: '/api',
      },
      {
        label: 'an element of a global',
        declaration: 'const API = `${window.hosts[0]}/api`;',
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
        label: 'a default after a trimmed read',
        declaration: `const API = process.env.API_URL.trim() || '/api';`,
      },
      {
        label: 'a default after a read, then a call',
        declaration: `const API = process.env.API_URL || getBase() || '/api';`,
      },
      {
        label: 'a default after arithmetic on reads',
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
      {
        label: 'a member of a namespace import',
        declaration: "import * as root from './root';\nconst API = `${root.ROOT}/v1`;",
      },
      {
        label: 'a member of a default import',
        declaration: "import config from './config';\nconst API = `${config.api}/v1`;",
      },
      {
        label: 'a member of a required module',
        declaration: "const root = require('./root');\nconst API = root.ROOT + '/v1';",
      },
      {
        label: 'a member of an object of the file',
        declaration: "const config = { api: '/api' };\nconst API = `${config.api}/v1`;",
      },
      {
        label: 'an element of an array of the file',
        declaration: "const roots = ['/api'];\nconst API = `${roots[0]}/v1`;",
      },
      {
        label: 'a member of an object literal',
        declaration: "const API = `${{ api: '/api' }.api}/v1`;",
      },
      {
        label: 'a member through an alias',
        declaration:
          "import * as root from './root';\nconst alias = root;\nconst API = `${alias.ROOT}/v1`;",
      },
      {
        label: 'a member of a member of an import',
        declaration: "import config from './config';\nconst API = `${config.api.root}/v1`;",
      },
      {
        label: 'a member of a binding assigned again',
        declaration: 'let config = load();\nconfig = other();\nconst API = `${config.host}/v1`;',
      },
      {
        label: 'a part read before it is initialized',
        declaration: "const API = `${ROOT}/v1`;\nconst ROOT = '/api';",
      },
      {
        label: 'aliases that name each other',
        declaration: 'var a = b;\nvar b = a;\nconst API = `${a.host}/v1`;',
      },
      { label: 'a slash that ends the path', declaration: `const API = '/api/';` },
      { label: 'slashes that end the path', declaration: `const API = '/api///';` },
      {
        label: 'a loopback URL that ends with a slash',
        declaration: `const API = 'http://127.0.0.1:8080/api/v1/';`,
      },
      {
        label: 'a call on a path of the file',
        declaration:
          "const ROOT = (process.env.API_URL || '/api').replace(/\\/+$/, '');\nconst API = `${ROOT}/v2`;",
      },
      {
        label: 'a conditional between two paths',
        declaration: "const API = (isAdmin ? '/admin' : '/public') + '/api';",
      },
      {
        label: 'a path behind &&',
        declaration: "const API = (flag && '/admin') + '/api';",
      },
      {
        label: 'a call given an import',
        declaration: "import { ROOT } from './root';\nconst API = `${String(ROOT)}/v2`;",
      },
      {
        label: 'a method of an import',
        declaration: "import { ROOT } from './root';\nconst API = ROOT.replace(/x/, '') + '/v2';",
      },
      {
        label: 'a conditional on an import',
        declaration: "import { ROOT } from './root';\nconst API = (ROOT ? ROOT : '') + '/v2';",
      },
      {
        label: 'a method of a binding assigned again',
        declaration: "let ROOT = '/api';\nROOT = '/v3';\nconst API = ROOT.trim() + '/v2';",
      },
      {
        label: 'a call of a function of the file',
        declaration: "function root() { return '/api'; }\nconst API = `${root()}/v2`;",
      },
      {
        label: 'a destructured part',
        declaration: 'const { ROOT } = config;\nconst API = `${ROOT}/v2`;',
      },
      { label: 'a joined array', declaration: "const API = ['/api', 'v1'].join('/') + '/v2';" },
      {
        label: 'a template inside a call',
        declaration: "const V = 'v1';\nconst API = String(`${V}`) + '/v2';",
      },
      {
        label: 'a number before a path',
        declaration: "const VERSION = 2;\nconst API = VERSION + '/api';",
      },
      { label: 'a number that is not digits', declaration: "const API = '/api/v' + 1.0;" },
      {
        label: 'a part that is not static after the path',
        declaration: 'const API = `${location.origin}/api${suffix}`;',
      },
      {
        label: 'a member of a required package',
        declaration: "const API = require('api-config').root + '/v1';",
      },
      {
        label: 'a member of a dynamic import',
        declaration: "const API = (await import('api-config')).root + '/v1';",
      },
      {
        label: 'a part that is a required package',
        declaration: "const ROOT = require('api-config');\nconst API = `${ROOT}/v1`;",
      },
      {
        label: 'an env member of another object',
        declaration: "const API = config.env.API_URL || '/api';",
      },
      {
        label: 'a member of process that is not env',
        declaration: "const API = process.argv.API_URL || '/api';",
      },
      {
        label: 'a template path inside a call',
        declaration: "const API = normalize(`/api`) + '/v2';",
      },
      {
        label: 'a call given an import by shorthand',
        declaration: "import { ROOT } from './root';\nconst API = build({ ROOT }) + '/v2';",
      },
      {
        label: 'a member of this',
        declaration: 'const API = `${this.root}/v2`;',
      },
      {
        label: 'a process the file declares',
        declaration:
          "const process = { env: { API_URL: '/v2' } };\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'an environment variable the file sets',
        declaration: "process.env.API_URL = '/v2';\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'an environment the file replaces',
        declaration:
          "process.env = { API_URL: '/v2' };\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'an environment variable given a default',
        declaration:
          "process.env['API_URL'] ??= '/v2';\nconst API = process.env.API_URL ?? '/api';",
      },
      {
        label: 'the base URL Vite sets',
        declaration: "const API = import.meta.env.BASE_URL || '/api';",
      },
      {
        label: 'the base URL Vite sets, by its key',
        declaration: "const API = import.meta.env['BASE_URL'] || '/api';",
      },
      { label: 'a WebSocket URL', declaration: "const API = 'ws://localhost:3001/api';" },
      { label: 'a database URL', declaration: "const API = 'mongodb://localhost:27017/app';" },
      { label: 'a file URL', declaration: "const API = 'file://localhost/srv';" },
      {
        label: 'text before a URL',
        declaration: "const API = 'v1' + 'http://localhost:3001/api';",
      },
      { label: 'a parent segment', declaration: `const API = '/api/../admin';` },
      { label: 'a parent segment that ends the path', declaration: `const API = '/api/v1/..';` },
      { label: 'a parent segment before a slash', declaration: `const API = '/api/v1/../';` },
      { label: 'a current segment', declaration: `const API = '/api/./v1';` },
      { label: 'an encoded parent segment', declaration: `const API = '/api/%2e%2E/admin';` },
      { label: 'a half-encoded parent segment', declaration: `const API = '/api/.%2e/admin';` },
      { label: 'an encoded current segment', declaration: `const API = '/%2E/api';` },
      {
        label: 'a parent segment after a host',
        declaration: `const API = 'http://localhost:3000/api/../admin';`,
      },
      {
        label: 'a parent segment joined from parts',
        declaration: `const ROOT = '/api/..';\nconst API = ROOT + '/admin';`,
      },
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
      expect(baseOf("const API = '/api';\nrequest(`${/* base */ API}/users`);")).toEqual(
        path('/api'),
      );
    });

    it('declines a part given by a parameter that has a default, or named process', () => {
      expect(
        baseOf(
          "function load(base = '/api') { const API = `${base}/v2`; return request(`${API}/users`); }",
        ),
      ).toBeUndefined();
      expect(
        baseOf(
          "function load(process) { const API = process.env.API_URL || '/api'; return request(`${API}/users`); }",
        ),
      ).toBeUndefined();
      // `new.target` is the other meta property: its `env` is no environment.
      expect(
        baseOf(
          "function Load() { const API = new.target.env.API_URL || '/api'; return request(`${API}/users`); }",
        ),
      ).toBeUndefined();
    });

    it('takes a parameter that opens the value for an origin', () => {
      expect(
        baseOf(
          'function load(host) { const API = `${host}/api`; return request(`${API}/users`); }',
        ),
      ).toEqual(path('/api'));
      expect(
        baseOf(
          'function load(config) { const API = `${config.host}/api`; return request(`${API}/users`); }',
        ),
      ).toEqual(path('/api'));
      expect(
        baseOf(
          'function load(options) { const API = `${options.getHost()}/api`; return request(`${API}/users`); }',
        ),
      ).toEqual(path('/api'));
    });

    it('reads a constant beside an `export * as` of the same name', () => {
      // The export names a module for importers and declares no binding here.
      expect(baseOf(`export * as API from './other';\nconst API = '/api';\n${use}`)).toEqual(
        path('/api'),
      );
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

    it('declines a name bound to a whole module', () => {
      expect(baseOf(`import * as API from './constants';\n${use}`)).toBeUndefined();
      // What `require` returns is the module's `module.exports`, which is not followed.
      expect(baseOf(`const API = require('./constants');\n${use}`)).toBeUndefined();
    });

    it('names the export a destructured require binds', () => {
      const imported = (importedName: string): FetchUrlBase => ({
        kind: 'import',
        specifier: './constants',
        importedName,
      });
      expect(baseOf(`const { API } = require('./constants');\n${use}`)).toEqual(imported('API'));
      expect(baseOf(`const { BASE: API } = require('./constants');\n${use}`)).toEqual(
        imported('BASE'),
      );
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

    it.each([
      {
        label: 'an exported object',
        source: `module.exports = { API: '/api', 'ROOT': "/root" };`,
        expected: ['API /api', 'ROOT /root'],
      },
      {
        label: 'a binding of the file',
        source: `const API = '/api';\nmodule.exports = { API, BASE: API };\nexports.V1 = API;`,
        expected: ['API /api', 'BASE /api'],
      },
      {
        label: 'a member of module.exports',
        source: `module.exports.API = process.env.API_URL || '/api';`,
        expected: ['API /api'],
      },
      {
        label: 'a member of exports',
        source: `const ROOT = '/api';\nexports.API = ROOT + '/v1';`,
        expected: ['API /api/v1'],
      },
      {
        label: 'a whole-module value',
        source: `module.exports = '/api';`,
        expected: ['default /api'],
      },
      {
        label: 'a parenthesized object',
        source: `module.exports = ({ API: '/api' });`,
        expected: ['API /api'],
      },
      {
        label: 'members added after the object',
        source: `module.exports = { API: '/api' };\nmodule.exports.V2 = '/v2';`,
        expected: ['API /api', 'V2 /v2'],
      },
      {
        label: 'the object that replaces members',
        source: `module.exports.API = '/api';\nmodule.exports = { V2: '/v2' };`,
        expected: ['V2 /v2'],
      },
      {
        label: 'the object, not a later alias write',
        source: `module.exports = { API: '/api' };\nexports.API = '/v2';`,
        expected: ['API /api'],
      },
      {
        label: 'the object, not an earlier alias write',
        source: `exports.API = '/v2';\nmodule.exports = { API: '/api' };`,
        expected: ['API /api'],
      },
      {
        label: 'both names of a chained assignment',
        source: `exports.a = exports.b = '/api';`,
        expected: ['a /api', 'b /api'],
      },
      {
        label: 'exports beside an export statement',
        source: `export const API = '/api';\nexports.V2 = '/v2';`,
        expected: ['API /api', 'V2 /v2'],
      },
      {
        label: 'the last assignment of a name',
        source: `exports.API = '/api';\nexports.API = '/v2';`,
        expected: ['API /v2'],
      },
      {
        label: 'the last of the two forms',
        source: `exports.API = '/api';\nmodule.exports.API = '/v2';\nexports.V1 = '/v1';`,
        expected: ['API /v2', 'V1 /v1'],
      },
      {
        label: 'the last of two equal keys',
        source: `module.exports = { API: '/api', API: '/v2' };`,
        expected: ['API /v2'],
      },
      {
        label: 'the last replacement',
        source: `module.exports = { API: '/api', ...rest };\nmodule.exports = { V2: '/v2' };`,
        expected: ['V2 /v2'],
      },
      {
        label: 'a parenthesized assignment',
        source: `(module.exports.API = '/api');`,
        expected: ['API /api'],
      },
      {
        label: 'assignments in a sequence',
        source: `exports.API = '/api', exports.V2 = '/v2';`,
        expected: ['API /api', 'V2 /v2'],
      },
      {
        label: 'an empty key beside a name',
        source: `module.exports = { '': '/empty', API: '/api' };`,
        expected: [' /empty', 'API /api'],
      },
      {
        label: 'a comment among the members',
        source: `module.exports = { /* base */ API: '/api' };`,
        expected: ['API /api'],
      },
    ])('lists the CommonJS bases of $label', ({ source, expected }) => {
      const { context: ctx } = context(source);
      const constants = ctx.urlConstants();
      expect(
        constants.map((constant) => `${constant.exportedNames.join(',')} ${constant.path}`).sort(),
      ).toEqual(expected);
      // Each is a local export, where the walk of a barrel ends.
      for (const constant of constants)
        for (const exportedName of constant.exportedNames)
          expect(ctx.reexports().filter((entry) => entry.exportedName === exportedName)).toEqual([
            { filePath, exportedName },
          ]);
    });

    it.each([
      {
        label: 'a name assigned a call later',
        source: `exports.API = '/api';\nexports.API = compute();`,
      },
      {
        label: 'a binding export assigned again',
        source: `const API = '/api';\nexports.API = API;\nexports.API = other;`,
      },
      { label: 'an assignment in a branch', source: `if (flag) exports.API = '/api';` },
      {
        label: 'an assignment in a function',
        source: `function setup() { exports.API = '/api'; }`,
      },
      { label: 'an assignment in a condition', source: `flag && (exports.API = '/api');` },
      {
        label: 'an assignment in a declaration',
        source: `const API = (exports.API = '/api');`,
      },
      {
        label: 'a replacement that drops the name',
        source: `module.exports = { API: '/api' };\nmodule.exports = {};`,
      },
      {
        label: 'a replacement by a spread',
        source: `module.exports = { API: '/api' };\nmodule.exports = { ...rest };`,
      },
      { label: 'a spread member', source: `module.exports = { API: '/api', ...rest };` },
      { label: 'a computed key', source: `module.exports = { API: '/api', [key]: '/v2' };` },
      { label: 'a method of the same name', source: `module.exports = { API: '/api', API() {} };` },
      { label: 'an escaped key', source: `module.exports = { 'A\\x50I': '/api' };` },
      { label: 'a key that is only an escape', source: `module.exports = { '\\x41': '/api' };` },
      {
        label: 'a replacement in a function',
        source: `function reset() { module.exports = { API: '/api' }; }`,
      },
      {
        label: 'a shorthand member beside another use',
        source: `const API = '/api';\nmodule.exports = { API };\nif (require.main === module) start();`,
      },
      {
        label: 'a computed member write',
        source: `exports.API = '/api';\nexports['API'] = '/v2';`,
      },
      { label: 'a deleted member', source: `exports.API = '/api';\ndelete exports.API;` },
      { label: 'a member appended to', source: `exports.API = '/api';\nexports.API += '/v2';` },
      {
        label: 'Object.assign on the exports',
        source: `exports.API = '/api';\nObject.assign(module.exports, { API: '/v2' });`,
      },
      {
        label: 'an alias assigned again',
        source: `exports = module.exports = { API: '/api' };`,
      },
      {
        label: 'another use of module',
        source: `exports.API = '/api';\nif (require.main === module) start();`,
      },
      {
        label: 'an export read back',
        source: `exports.API = '/api';\nexports.V1 = exports.API + '/v1';`,
      },
      {
        label: 'a shadowed module',
        source: `function install(module) { module.exports = { API: '/v2' }; }\nexports.API = '/api';`,
      },
      {
        label: 'a binding read before it is set',
        source: `exports.API = API;\nconst API = '/api';`,
      },
      {
        label: 'values that hold no path',
        source: `module.exports = { API: getBase(), HOST: 'https://api.example.com/v1' };`,
      },
      { label: 'a required value', source: `module.exports = { API: require('./other').API };` },
      { label: 'an empty assignment target', source: `module.exports = undefined;` },
    ])('lists no CommonJS base for $label', ({ source }) => {
      expect(context(source).context.urlConstants()).toEqual([]);
    });

    it('lists one default base when two forms export it, and drops it downstream', () => {
      const { context: ctx } = context(`export default '/api';\nmodule.exports = '/v2';`);
      expect(
        ctx
          .urlConstants()
          .map((constant) => constant.path)
          .sort(),
      ).toEqual(['/api', '/v2']);
      expect(ctx.reexports()).toEqual([{ filePath, exportedName: 'default' }]);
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

  it('declines a part read from an enum of the file', () => {
    expect(
      baseOf("enum Api { Base = '/api' }\nconst API = `${Api.Base}/v2`;\n" + use),
    ).toBeUndefined();
  });

  it('lists an export of the module, not of a namespace', () => {
    const constants = (source: string) => context(source).context.urlConstants();
    expect(
      constants(
        `export namespace Legacy { export const API = '/legacy'; }\nexport const API = getBase();`,
      ),
    ).toEqual([]);
    expect(
      constants(
        `export namespace Internal { export const API = '/internal'; }\nexport const API = '/api';`,
      ),
    ).toEqual([{ filePath: 'client.ts', exportedNames: ['API'], path: '/api' }]);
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
    {
      label: 'a segment that starts with a dot',
      url: '${API}/.well-known/keys',
      expected: '/api/.well-known/keys',
    },
    { label: 'dots inside a segment', url: '`${API}/a..b/..c/d.`', expected: '`/api/a..b/..c/d.`' },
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
    { label: 'a parent segment after the base', url: '${API}/../admin' },
    { label: 'a parent segment deeper in the path', url: '`${API}/users/../admin`' },
    { label: 'a parent segment that ends the URL', url: '${API}/..' },
    { label: 'a quoted parent segment at the end', url: '`${API}/..`' },
    { label: 'a parent segment before a query', url: '${API}/..?page=1' },
    { label: 'a parent segment before a fragment', url: '${API}/..#top' },
    { label: 'a current segment after the base', url: '${API}/./users' },
    { label: 'an encoded parent segment', url: '${API}/%2E%2e/admin' },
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
