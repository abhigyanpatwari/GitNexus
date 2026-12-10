/**
 * The path a URL base constant holds: what the per-file context reads from a
 * `${name}` that opens a request URL, what a module exports for the calls that
 * import one, and how an imported base is resolved after parsing.
 */
import {
  createFetchWrapperContext,
  snapshotDependencies,
} from '../../src/core/ingestion/languages/typescript/fetch-wrapper.js';
import {
  readUrlBasePath,
  urlBaseName,
  type UrlBaseScope,
} from '../../src/core/ingestion/languages/typescript/fetch-url-base.js';
import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import JavaScript from 'tree-sitter-javascript';
import TypeScript from 'tree-sitter-typescript';
import {
  type FetchWrapperCall,
  type FetchWrapperReexport,
} from '../../src/core/ingestion/route-extractors/fetch-wrapper.js';
import { resolveFetchWrapperTargets } from '../../src/core/ingestion/route-extractors/fetch-wrapper-index.js';
import type { FetchWrapperDef } from '../../src/core/ingestion/workers/parse-worker.js';
import {
  resolveFetchUrlBases,
  urlBaseLabel,
  hasDotSegment,
  INTERPOLATION,
  withUrlBasePath,
  type FetchUrlBase,
  type FetchUrlConstant,
} from '../../src/core/ingestion/route-extractors/fetch-url-base.js';
import { normalizeFetchURL } from '../../src/core/ingestion/route-extractors/nextjs.js';
import {
  replaceTemplateSubstitutions,
  stripLeadingTemplatePrefix,
  templateSubstitutionEnd,
} from '../../src/core/ingestion/route-extractors/route-path.js';
import { normalizeConsumerPath } from '../../src/core/group/extractors/http-route-extractor.js';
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
      {
        label: 'a numeric zero default',
        declaration: "const API = 0 || '/api';",
        expected: '/api',
      },
      {
        label: 'a bound zero default',
        declaration: "const ZERO = 0; const API = ZERO || '/api';",
        expected: '/api',
      },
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
        label: 'a default beside a local process write',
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
      {
        label: 'a version written as a number',
        declaration: 'const VERSION = 2;\nconst API = `/api/v${VERSION}`;',
        expected: '/api/v2',
      },
      {
        label: 'a call given a key of the environment',
        declaration: "const API = `${Deno.env.get('API_URL')}/api`;",
        expected: '/api',
      },
      {
        label: 'an origin trimmed by a pattern',
        declaration: "const API = location.origin.replace(/\\/$/, '') + '/api';",
        expected: '/api',
      },
      {
        label: 'an origin cut by numbers',
        declaration: 'const API = `${location.href.slice(0, -1)}/api`;',
        expected: '/api',
      },
      {
        label: 'a choice between two origins',
        declaration: "const API = (window.API_HOST || location.origin) + '/api';",
        expected: '/api',
      },
      {
        label: 'an awaited call of a global',
        declaration: "const API = (await getOrigin()) + '/api';",
        expected: '/api',
      },
      {
        label: 'a default read through an alias',
        declaration: "const env = process.env;\nconst API = env.API_URL || '/api';",
        expected: '/api',
      },
      {
        label: 'a default beside a destructured read',
        declaration:
          "const { NODE_ENV } = process.env;\nconst API = process.env.API_URL || '/api';",
        expected: '/api',
      },
      {
        label: 'a default after a globalThis read',
        declaration: "const API = globalThis.process.env.API_URL || '/api';",
        expected: '/api',
      },
      {
        label: 'a default after a keyed process read',
        declaration: "const API = process['env'].API_URL || '/api';",
        expected: '/api',
      },
      {
        label: 'an origin beside a write to another name',
        declaration: "window.TITLE = 'x';\nconst API = `${location.origin}/api`;",
        expected: '/api',
      },
      {
        label: 'the highest port',
        declaration: "const API = 'http://localhost:65535/api';",
        expected: '/api',
      },
      {
        label: 'a port joined to strings',
        declaration: "const PORT = 3001;\nconst API = 'http://localhost:' + PORT + '/api';",
        expected: '/api',
      },
      {
        label: 'a default port',
        declaration: 'const API = `http://localhost:${process.env.PORT || 3001}/api`;',
        expected: '/api',
      },
      {
        label: 'two numbers side by side',
        declaration: 'const MAJOR = 1;\nconst MINOR = 2;\nconst API = `/api/v${MAJOR}${MINOR}`;',
        expected: '/api/v12',
      },
      {
        label: 'a loopback URL with an empty port',
        declaration: "const API = 'http://localhost:/api';",
        expected: '/api',
      },
      {
        label: 'a zero',
        declaration: 'const MAJOR = 0;\nconst API = `/api/v${MAJOR}`;',
        expected: '/api/v0',
      },
      {
        label: 'a default beside an assigned read',
        declaration:
          "let mode;\nmode = process.env.NODE_ENV;\nconst API = process.env.API_URL || '/api';",
        expected: '/api',
      },
      {
        label: 'a default beside an appended read',
        declaration:
          "let log = '';\nlog += process.env.NODE_ENV;\nconst API = process.env.API_URL || '/api';",
        expected: '/api',
      },
      {
        label: 'a keyed member of a global',
        declaration: "const API = `${window['API_HOST']}/api`;",
        expected: '/api',
      },
      {
        label: 'a member of a choice between globals',
        declaration: 'const API = `${(window.settings ?? self.settings).host}/api`;',
        expected: '/api',
      },
      {
        label: 'a member of either of two globals',
        declaration: 'const API = `${(window.settings || self.settings).host}/api`;',
        expected: '/api',
      },
      {
        label: 'a number joined to a string',
        declaration: "const VERSION = 2;\nconst API = `/api/v${VERSION + '-beta'}`;",
        expected: '/api/v2-beta',
      },
      {
        label: 'a number after a number and a string',
        declaration: "const VERSION = 2;\nconst API = `/api/v${VERSION + '.' + 1}`;",
        expected: '/api/v2.1',
      },
      {
        label: 'a default after a nullish chain of reads',
        declaration: "const API = (process.env.A_URL ?? process.env.B_URL) || '/api';",
        expected: '/api',
      },
      {
        label: 'a default after two reads joined by &&',
        declaration: "const API = (process.env.A_HOST && process.env.B_PATH) || '/api';",
        expected: '/api',
      },
      {
        label: 'a default beside a typeof guard',
        declaration:
          "if (typeof process !== 'undefined') boot();\nconst API = process.env.API_URL || '/api';",
        expected: '/api',
      },
      {
        label: 'a default beside other uses of process',
        declaration: "const cwd = process.cwd();\nconst API = process.env.API_URL || '/api';",
        expected: '/api',
      },
      {
        label: 'a default beside the URL of the module',
        declaration:
          "const here = new URL('.', import.meta.url);\nconst API = import.meta.env.VITE_API || '/api';",
        expected: '/api',
      },
      {
        label: 'a global beside a member of that name',
        declaration: "const state = {};\nstate.origin = 'x';\nconst API = origin + '/api';",
        expected: '/api',
      },
      {
        label: 'a name the body of a function declares',
        declaration: "const API = '/api';\nfunction load() {\n  function API() {}\n}",
        expected: '/api',
      },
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
      { label: 'a truthy numeric default', declaration: "const API = 1 || '/api';" },
      { label: 'a non-null numeric default', declaration: "const API = 0 ?? '/api';" },
      { label: 'a truthy string zero default', declaration: "const API = '0' || '/api';" },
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
        label: 'a member of an empty object of the file',
        declaration: 'const config = {};\nconst API = `${config.api}/v1`;',
      },
      {
        label: 'an element of an empty array of the file',
        declaration: 'const hosts = [];\nconst API = `${hosts[0]}/v1`;',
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
      { label: 'a port out of range', declaration: "const API = 'http://localhost:99999/api';" },
      { label: 'a port of six digits', declaration: "const API = 'http://localhost:123456/api';" },
      {
        label: 'a number with a leading zero',
        declaration: 'const VERSION = 010;\nconst API = `/api/v${VERSION}`;',
      },
      {
        label: 'a number with a separator',
        declaration: 'const PORT = 3_001;\nconst API = `http://localhost:${PORT}/api`;',
      },
      {
        label: 'a hexadecimal number',
        declaration: 'const VERSION = 0x10;\nconst API = `/api/v${VERSION}`;',
      },
      {
        label: 'a number too long to be exact',
        declaration: 'const ID = 12345678901234567890;\nconst API = `/api/${ID}`;',
      },
      { label: 'a call given a path', declaration: "const API = `${readEnv('/v2')}/api`;" },
      {
        label: 'a call given an origin and a word',
        declaration: "const API = `${join(location.origin, 'v2')}/api`;",
      },
      { label: 'a call given two keys', declaration: "const API = `${pick('api', 'v2')}/v1`;" },
      {
        label: 'an origin rewritten by words',
        declaration: "const API = location.origin.replace('http:', 'https:') + '/api';",
      },
      {
        label: 'a conditional of an origin and a path',
        declaration: "const API = (flag ? location.origin : '/v2') + '/api';",
      },
      {
        label: 'a member the file writes',
        declaration: "window.API_ROOT = '/v2';\nconst API = `${window.API_ROOT}/v1`;",
      },
      {
        label: 'a member the file appends to',
        declaration: "window.API_ROOT += '/v2';\nconst API = `${window.API_ROOT}/v1`;",
      },
      {
        label: 'a member the file updates',
        declaration: 'state.count++;\nconst API = `${state.host}/api`;',
      },
      {
        label: 'a member Object.assign writes',
        declaration:
          "Object.assign(window, { API_ROOT: '/v2' });\nconst API = `${window.API_ROOT}/v1`;",
      },
      {
        label: 'a member Object.defineProperty writes',
        declaration:
          "Object.defineProperty(window.config, 'root', { value: '/v2' });\nconst API = `${window.config.root}/v1`;",
      },
      {
        label: 'a name written with an escape',
        declaration: "const ROOT = '/v2';\nconst API = `${\\u0052OOT}/v1`;",
      },
      {
        label: 'a part declared by var in a branch',
        declaration: "if (flag) {\n  var ROOT = '/api';\n}\nconst API = `${ROOT}/v1`;",
      },
      { label: 'a var declared in a branch', declaration: "if (flag) {\n  var API = '/api';\n}" },
      {
        label: 'a var declared in a loop',
        declaration: "for (const item of items) {\n  var API = '/api';\n}",
      },
      {
        label: 'a var declared in a try block',
        declaration: "try {\n  var API = '/api';\n} catch {}",
      },
      { label: 'a var declared in a block', declaration: "{\n  var API = '/api';\n}" },
      { label: 'a var declared in a loop head', declaration: "for (var API = '/api'; ; ) break;" },
      { label: 'a base beside a call to eval', declaration: "eval(code);\nconst API = '/api';" },
      {
        label: 'a variable set through an alias',
        declaration:
          "const env = process.env;\nenv.API_URL = '/v2';\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'an alias of a written environment',
        declaration:
          "const env = import.meta.env;\nimport.meta.env.VITE_API = '/v2';\nconst API = `${env.VITE_API}/api`;",
      },
      {
        label: 'an environment given to a call',
        declaration:
          "Object.assign(process.env, { API_URL: '/v2' });\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'an environment alias given to a call',
        declaration: "const env = process.env;\nsetup(env);\nconst API = env.API_URL || '/api';",
      },
      {
        label: 'an environment alias exported whole',
        declaration:
          "const env = process.env;\nmodule.exports = { env };\nconst API = env.API_URL || '/api';",
      },
      {
        label: 'an alias of an environment alias',
        declaration:
          "const env = process.env;\nconst other = env;\nother.API_URL = '/v2';\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'a variable set by a key of process',
        declaration:
          "process['env'].API_URL = '/v2';\nconst API = `${globalThis.process.env.API_URL}/api`;",
      },
      {
        label: 'a variable set through globalThis',
        declaration:
          "globalThis.process.env.API_URL = '/v2';\nconst API = process['env'].API_URL + '/api';",
      },
      {
        label: 'an environment variable the file deletes',
        declaration: "delete process.env.API_URL;\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'a variable set by a pattern',
        declaration: "[process.env.API_URL] = list;\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'a default after a computed variable',
        declaration: "const API = process.env[name] || '/api';",
      },
      {
        label: 'an origin read by a computed key',
        declaration: 'const API = `${process.env[name]}/api`;',
      },
      {
        label: 'the base URL Vite sets, by an alias',
        declaration: 'const env = import.meta.env;\nconst API = `${env.BASE_URL}/api`;',
      },
      { label: 'the mode Vite sets', declaration: 'const API = `${import.meta.env.MODE}/api`;' },
      {
        label: 'a default after the base URL Vite sets',
        declaration: "const API = import.meta.env.BASE_URL || '/api';",
      },
      {
        label: 'an environment of an object of the file',
        declaration:
          "const host = { process: { env: {} } };\nconst API = host.process.env.API_URL || '/api';",
      },
      {
        label: 'a sum of two numbers',
        declaration: 'const MAJOR = 1;\nconst MINOR = 2;\nconst API = `/api/v${MAJOR + MINOR}`;',
      },
      {
        label: 'a number chosen by its value',
        declaration: 'const VERSION = 0;\nconst API = `/api/v${VERSION || 2}`;',
      },
      {
        label: 'a default port plus one',
        declaration: 'const API = `http://localhost:${(process.env.PORT || 3000) + 1}/api`;',
      },
      {
        label: 'a local process behind globalThis',
        declaration:
          "var process = { env: {} };\nconst API = globalThis.process.env.API_URL || '/api';",
      },
      {
        label: 'a variable the file counts up',
        declaration: "process.env.RETRIES++;\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'a variable set by an object pattern',
        declaration:
          "({ api: process.env.API_URL } = settings);\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'a variable set by a rest pattern',
        declaration: "[...process.env.API_URL] = list;\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'a variable set by a pattern default',
        declaration:
          "[process.env.API_URL = '/v2'] = list;\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'a variable set by a loop',
        declaration:
          "for (process.env.API_URL of list) break;\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'an environment used as a key',
        declaration:
          "const seen = registry[process.env];\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'a URL built on a path',
        declaration: "const API = `${new URL('/v2', location.origin)}/api`;",
      },
      { label: 'a call given a negation', declaration: 'const API = `${getHost(!secure)}/api`;' },
      {
        label: 'a sum with an assigned number',
        declaration: 'let major;\nconst API = `/api/v${(major = 1) + 2}`;',
      },
      {
        label: 'a member Object.defineProperties writes',
        declaration:
          "Object.defineProperties(window, { API_ROOT: { value: '/v2' } });\nconst API = `${window.API_ROOT}/v1`;",
      },
      {
        label: 'a member Reflect.set writes',
        declaration:
          "Reflect.set(window, 'API_ROOT', '/v2');\nconst API = `${window.API_ROOT}/v1`;",
      },
      {
        label: 'a member Reflect.defineProperty writes',
        declaration:
          "Reflect.defineProperty(window, 'API_ROOT', { value: '/v2' });\nconst API = `${window.API_ROOT}/v1`;",
      },
      {
        label: 'a global the file assigns',
        declaration: "API_ROOT = '/v2';\nconst API = `${API_ROOT}/v1`;",
      },
      {
        label: 'a global the file appends to',
        declaration: "API_ROOT += '/v2';\nconst API = `${API_ROOT}/v1`;",
      },
      {
        label: 'a member an array pattern writes',
        declaration: "[window.API_ROOT] = ['/v2'];\nconst API = `${window.API_ROOT}/v1`;",
      },
      {
        label: 'a member an object pattern writes',
        declaration:
          '({ root: window.API_ROOT } = settings);\nconst API = `${window.API_ROOT}/v1`;',
      },
      {
        label: 'a global a shorthand pattern writes',
        declaration: '({ API_ROOT } = settings);\nconst API = `${API_ROOT}/v1`;',
      },
      {
        label: 'an environment destructured from process',
        declaration:
          "const { env } = process;\nenv.API_URL = '/v2';\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'a process under another name',
        declaration:
          "const proc = process;\nproc.env.API_URL = '/v2';\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'a default read through a renamed process',
        declaration: "const proc = process;\nconst API = proc.env.API_URL || '/api';",
      },
      {
        label: 'a process given to a call',
        declaration: "setup(process);\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'a process destructured from a global',
        declaration:
          "const { process: proc } = globalThis;\nproc.env.API_URL = '/v2';\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'a process taken whole from a global',
        declaration:
          "const { process } = globalThis;\nconst API = globalThis.process.env.API_URL || '/api';",
      },
      {
        label: 'a variable set through a renamed global',
        declaration:
          "const root = globalThis;\nroot.process.env.API_URL = '/v2';\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'a variable set by an escaped property',
        declaration:
          "process.\\u0065nv.API_URL = '/v2';\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'a computed member of process',
        declaration: "process[`env`].API_URL = '/v2';\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'import.meta under another name',
        declaration: 'const meta = import.meta;\nconst API = `${meta.env.BASE_URL}/api`;',
      },
      {
        label: 'a default read through a renamed meta',
        declaration: "const meta = import.meta;\nconst API = meta.env.VITE_API || '/api';",
      },
      {
        label: 'import.meta given to a call',
        declaration: "setup(import.meta);\nconst API = import.meta.env.VITE_API || '/api';",
      },
      {
        label: 'a member a loop assigns',
        declaration: 'for (window.API_ROOT of roots) break;\nconst API = `${window.API_ROOT}/v1`;',
      },
      {
        label: 'a member written through an alias',
        declaration:
          "const page = window;\npage.API_ROOT = '/v2';\nconst API = `${window.API_ROOT}/v1`;",
      },
      {
        label: 'a member written through two aliases',
        declaration:
          "const page = window;\nconst view = page;\nview.API_ROOT = '/v2';\nconst API = `${window.API_ROOT}/v1`;",
      },
      {
        label: 'a member of another name of the global',
        declaration: "window.API_ROOT = '/v2';\nconst API = `${globalThis.API_ROOT}/v1`;",
      },
      {
        label: 'a global written as a member',
        declaration: "window.API_ROOT = '/v2';\nconst API = `${API_ROOT}/v1`;",
      },
      {
        label: 'a member of a global assigned bare',
        declaration: "API_ROOT = '/v2';\nconst API = `${window.API_ROOT}/v1`;",
      },
      {
        label: 'a member written through a part of it',
        declaration:
          "const settings = config.api;\nsettings.origin = '/v2';\nconst API = `${config.api.origin}/v1`;",
      },
      {
        label: 'a default beside a destructured process',
        declaration:
          "function setup() { const { process } = globalThis; process.env.API_URL = '/v2'; }\nconst API = process.env.API_URL || '/api';",
      },
      {
        label: 'a sum of numbers inside the value',
        declaration: "const API = '/v' + (1 + 2 + '');",
      },
      {
        label: 'a number that names itself',
        declaration: "const n = n + 1;\nconst API = '/v' + n;",
      },
      {
        label: 'a global an array pattern assigns',
        declaration: "[host] = ['/v2'];\nconst API = host + '/api';",
      },
      {
        label: 'a global a pair of a pattern assigns',
        declaration: "({ a: host } = settings);\nconst API = host + '/api';",
      },
      {
        label: 'an origin a block function also names',
        declaration:
          "var host = location.origin;\n{ function host() {} }\nconst API = host + '/api';",
      },
      // Node 22: `undefined + '/api'` is the string 'undefined/api', `new Request('undefined/api/users')`
      // throws, and `new URL('/x', undefined)` throws: the global is a value, never an origin.
      { label: 'the global undefined', declaration: "const API = undefined + '/api';" },
      {
        label: 'the global undefined in a template',
        declaration: 'const API = `${undefined}/api`;',
      },
      { label: 'the global NaN', declaration: "const API = NaN + '/api';" },
      { label: 'the global Infinity', declaration: "const API = Infinity + '/api';" },
      {
        label: 'the global undefined named by an alias',
        declaration: "const none = undefined;\nconst API = none + '/api';",
      },
      {
        label: 'the global undefined under a default',
        declaration: "const API = (flag ? undefined : '') + '/api';",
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
      { label: 'a string URL', url: `'/api/users'` },
      { label: 'a concatenation', url: `API + '/users'` },
      { label: 'a parent segment in the path', url: '`${API}/../admin`' },
      { label: 'a current segment in the path', url: '`${API}/./users`' },
      { label: 'a backslash before a path segment', url: '`${API}/users\\\\admin`' },
      { label: 'an escape in the path', url: '`${API}/\\x2e\\x2e/admin`' },
      { label: 'a unicode escape in the path', url: '`${API}/foo\\u002fadmin`' },
      { label: 'a braced unicode escape in the path', url: '`${API}/foo\\u{2f}admin`' },
      { label: 'an escaped slash in the path', url: '`${API}/foo\\/admin`' },
      { label: 'an escaped question mark in the path', url: '`${API}/foo\\?x/../admin`' },
      { label: 'an escaped hash in the path', url: '`${API}/foo\\#x/../admin`' },
      { label: 'an escaped dot segment', url: '`${API}/\\u002e\\u002e/admin`' },
      { label: 'a line continuation in the path', url: '`${API}/foo\\\nadmin`' },
      { label: 'a line break in the path', url: '`${API}/\n../admin`' },
      { label: 'a tab in the path', url: '`${API}/\t../admin`' },
      {
        label: 'a parent segment after a later part',
        url: '`${API}/files${suffix("}?")}/../admin`',
      },
      { label: 'a parent segment before a query', url: '`${API}/../admin?x=1`' },
    ])('declines $label', ({ url }) => {
      expect(
        baseOf(`const API = '/api';\nconst HOST = '/host';\nrequest(${url});`),
      ).toBeUndefined();
    });

    it.each([
      { label: 'a brace in a later substitution', url: '`${API}/files${suffix("}?")}/users`' },
      { label: 'a query added by a later substitution', url: '`${API}/list${q ? `?q=${q}` : ""}`' },
      { label: 'a parent segment in the query', url: '`${API}/users?next=/../admin`' },
      { label: 'an escape in the query', url: '`${API}/users?name=a\\\\tb`' },
      { label: 'a query that opens a later part', url: '`${API}/users/${id}?next=/../admin`' },
      {
        label: 'a parent segment after a query part',
        url: '`${API}/users/${id}?next=${next}/../admin`',
      },
    ])('reads the base before $label', ({ url }) => {
      expect(baseOf(`const API = '/api';\nrequest(${url});`)).toEqual(path('/api'));
    });

    // `withUrlBasePath` and the node agree where the substitution ends, so a brace in a comment of
    // it, before or after the name, leaves the base read. Node evaluates each URL to /api/users.
    it.each([
      { label: 'a block comment after the name', url: '`${API /* } */}/users`' },
      { label: 'a block comment before the name', url: '`${/* } */ API}/users`' },
      { label: 'a line comment after the name', url: '`${API // }\n}/users`' },
      { label: 'a comment with a slash and a brace', url: '`${API /* } / { */}/users`' },
    ])('reads the base of a substitution with $label that holds a brace', ({ url }) => {
      expect(new Function('API', `return ${url};`)('/api')).toBe('/api/users');
      expect(baseOf(`const API = '/api';\nrequest(${url});`)).toEqual(path('/api'));
    });

    it('declines a base declared below the name of a member that requests through it', () => {
      const below = "\nvar API = '/api';";
      // A computed name runs when the class or the object is created.
      expect(baseOf(`class Client { [request(\`\${API}/users\`)]() {} }${below}`)).toBeUndefined();
      expect(baseOf(`const client = { [request(\`\${API}/users\`)]: 1 };${below}`)).toBeUndefined();
      // The body of a member runs when it is called.
      expect(baseOf(`class Client { load() { return ${use} } }${below}`)).toEqual(path('/api'));
      expect(baseOf(`const client = { load: () => request(\`\${API}/users\`) };${below}`)).toEqual(
        path('/api'),
      );
    });

    it('declines a name a script binds otherwise than a module does', () => {
      // A function expression names itself until the `var` of that name runs.
      expect(
        baseOf('const load = function API() {\n  ' + use + "\n  var API = '/api';\n};"),
      ).toBeUndefined();
      expect(
        baseOf("const load = function named() {\n  var API = '/api';\n  " + use + '\n};'),
      ).toEqual(path('/api'));
      // A function declared in a block is hoisted out of it.
      expect(
        baseOf("const API = '/api';\nfunction load() {\n  { function API() {} }\n  " + use + '\n}'),
      ).toBeUndefined();
      // A member of the global object is the `var` of that name.
      expect(baseOf("var API = '/api';\nwindow.API = '/v2';\n" + use)).toBeUndefined();
      expect(baseOf("var API = '/api';\nwindow.OTHER = '/v2';\n" + use)).toEqual(path('/api'));
      // `arguments` writes the parameters of its function, through an arrow too.
      const load = (statement: string) =>
        `function load(root) { ${statement} const API = \`\${root}/api\`; return ${use} }`;
      expect(baseOf(load(''))).toEqual(path('/api'));
      expect(baseOf(load("arguments[0] = '/v2';"))).toBeUndefined();
      expect(baseOf(load("const reset = () => { arguments[0] = '/v2'; };"))).toBeUndefined();
      // A member name runs in the function that creates the class, as what the class extends does.
      expect(baseOf(load("class Model { [(arguments[0] = '/v2')]() {} }"))).toBeUndefined();
      expect(baseOf(load("class Model extends (arguments[0] = '/v2', Base) {}"))).toBeUndefined();
    });

    it('stops at a value nested or spread beyond its limits', () => {
      const chained = (links: number) =>
        [
          "const A0 = '/api';",
          ...Array.from({ length: links }, (_, index) => `const A${index + 1} = A${index};`),
          `const API = A${links};`,
          use,
        ].join('\n');
      expect(baseOf(chained(31))).toEqual(path('/api'));
      expect(baseOf(chained(32))).toBeUndefined();
      const nested = (levels: number) => {
        let value = "'/api'";
        for (let level = 0; level < levels; level++) value = `\`\${${value}}\``;
        return `const API = ${value};\n${use}`;
      };
      expect(baseOf(nested(32))).toEqual(path('/api'));
      expect(baseOf(nested(33))).toBeUndefined();
      const spread = (parts: number) => `const API = \`/api${"${''}".repeat(parts)}\`;\n${use}`;
      expect(baseOf(spread(255))).toEqual(path('/api'));
      expect(baseOf(spread(256))).toBeUndefined();
      // A concatenation nests to the left, or to the right when grouped; a
      // member chain and a call nest inward.
      const joined = (parts: number) => `const API = '/api'${" + ''".repeat(parts - 1)};\n${use}`;
      expect(baseOf(joined(33))).toEqual(path('/api'));
      expect(baseOf(joined(34))).toBeUndefined();
      const grouped = (parts: number) =>
        `const API = '/api'${" + (''".repeat(parts - 1)}${')'.repeat(parts - 1)};\n${use}`;
      expect(baseOf(grouped(33))).toEqual(path('/api'));
      expect(baseOf(grouped(34))).toBeUndefined();
      const members = (links: number) =>
        `const API = \`\${window${'.next'.repeat(links)}}/api\`;\n${use}`;
      expect(baseOf(members(32))).toEqual(path('/api'));
      expect(baseOf(members(33))).toBeUndefined();
      const wrapped = (calls: number) =>
        `const API = \`\${${'wrap('.repeat(calls)}origin${')'.repeat(calls)}}/api\`;\n${use}`;
      expect(baseOf(wrapped(32))).toEqual(path('/api'));
      expect(baseOf(wrapped(33))).toBeUndefined();
      // A number is one through any chain of bindings: the sum is not joined as text.
      const summed = (links: number) =>
        [
          'const N0 = 1;',
          ...Array.from({ length: links }, (_, index) => `const N${index + 1} = N${index};`),
          `const API = \`/api/v\${N${links} + 1}\`;`,
          use,
        ].join('\n');
      expect(baseOf(summed(1))).toBeUndefined();
      expect(baseOf(summed(20))).toBeUndefined();
    });

    it('reads a var declared in the body of a function, and none declared deeper', () => {
      const request = 'return request(`${API}/users`);';
      expect(baseOf(`function load() { var API = '/api'; ${request} }`)).toEqual(path('/api'));
      expect(baseOf(`const load = () => { var API = '/api'; ${request} };`)).toEqual(path('/api'));
      expect(baseOf(`export var API = '/api';\n${use}`)).toEqual(path('/api'));
      expect(
        baseOf(`function load() { if (ready) { var API = '/api'; } ${request} }`),
      ).toBeUndefined();
    });

    it('reads the base from a comment-wrapped or parenthesized name', () => {
      expect(baseOf("const API = '/api';\nrequest(`${(API)}/users`);")).toEqual(path('/api'));
      expect(baseOf("const API = '/api';\nrequest(`${ API }/users`);")).toEqual(path('/api'));
      expect(baseOf("const API = '/api';\nrequest(`${/* base */ API}/users`);")).toEqual(
        path('/api'),
      );
    });

    it('declines a parameter with a default, and an env that is not the environment', () => {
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

    it('takes no URL from a wrapped argument, in an instance field or elsewhere', () => {
      // Only a string or a template that is the argument itself is a candidate.
      const calls = (source: string) => context(source).context.calls();
      expect(
        calls("class Client { users = request((`${API}/users`)); }\nconst API = '/api';"),
      ).toEqual([]);
      expect(calls("const API = '/api';\nrequest((`${API}/users`));")).toEqual([]);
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

    it('declines a URL that opens with a member of a namespace import', () => {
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

    it('records every export of the module, a base or not', () => {
      const names = (source: string) =>
        context(source)
          .context.reexports()
          .map((entry) => (entry.from ? `${entry.exportedName} forwarded` : entry.exportedName))
          .sort();
      expect(
        names(
          [
            'export const version = 3;',
            'export function load() {}',
            'export class Client {}',
            'const hidden = 1;',
            'let later;',
            'export { later, hidden as shown };',
            "export { helper } from './helper';",
          ].join('\n'),
        ),
      ).toEqual(['Client', 'helper forwarded', 'later', 'load', 'shown', 'version']);
      // A CommonJS export too, whatever it is given and wherever it is assigned.
      expect(
        names(
          [
            'exports.version = 3;',
            'module.exports.load = () => {};',
            'if (legacy) exports.late = compute();',
            'function helper() {}',
            'exports.helper = helper;',
          ].join('\n'),
        ),
      ).toEqual(['helper', 'late', 'load', 'version']);
      expect(names('module.exports = { version: 3, load() {}, [key]: 1 };')).toEqual(['version']);
      // A member of another object is no export.
      expect(names('settings.version = 3;')).toEqual([]);
    });

    it('reads the name a string gives an export', () => {
      const { context: ctx } = context("const base = '/api';\nexport { base as 'API' };");
      expect(ctx.urlConstants()).toEqual([{ filePath, exportedNames: ['API'], path: '/api' }]);
      expect(ctx.reexports()).toEqual([{ filePath, exportedName: 'API' }]);
      // The empty string is a name too.
      expect(
        context("const base = '/api';\nexport { base as '' };").context.urlConstants(),
      ).toEqual([{ filePath, exportedNames: [''], path: '/api' }]);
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
        label: 'an empty key beside a name',
        source: `module.exports = { '': '/empty', API: '/api' };`,
        expected: [' /empty', 'API /api'],
      },
      {
        label: 'exports beside a class that uses this',
        source: `class Client {\n  constructor() {\n    this.base = 1;\n  }\n}\nexports.API = '/api';`,
        expected: ['API /api'],
      },
      {
        label: 'exports beside a function that returns',
        source: `function one() {\n  return arguments.length;\n}\nexports.API = '/api';`,
        expected: ['API /api'],
      },
      {
        label: 'a comment among the members',
        source: `module.exports = { /* base */ API: '/api' };`,
        expected: ['API /api'],
      },
      {
        label: 'exports beside a key a method computes',
        source: `exports.API = '/api';\nclass Model {\n  key() {\n    return { [this.id]: arguments[0] };\n  }\n}`,
        expected: ['API /api'],
      },
      {
        label: 'exports beside a key a pattern computes',
        source: `exports.API = '/api';\nclass Model {\n  read(row) {\n    const { [this.id]: value } = row;\n    return value;\n  }\n}`,
        expected: ['API /api'],
      },
      {
        label: 'exports beside a member a class names',
        source: `exports.API = '/api';\nfunction model() {\n  class Base { [this.name]() {} }\n  return Base;\n}`,
        expected: ['API /api'],
      },
      {
        label: 'exports beside a member a function names',
        source: `exports.API = '/api';\nfunction model() {\n  return class { [this.name]() {} };\n}`,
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

    it('names no export after a string key written with an escape', () => {
      // Node reads `'A\x50I'` as the key `API`; its first fragment alone says `A`.
      const { context: ctx } = context(
        "const a = './x';\nmodule.exports = { 'A\\x50I': a, B: a };",
      );
      expect(ctx.reexports().map((entry) => entry.exportedName)).toEqual(['B']);
    });

    // The loader is the `require` Node passes to the module. A file that declares its own `require`
    // runs that one: `function require() {}` makes the call below an ordinary call, which loads
    // nothing, so what the file exports is no later than any module it loads.
    describe('a require the file declares itself', () => {
      const afterLoad = (source: string) =>
        context(source)
          .context.urlConstants(true)
          .map((constant) => constant.afterLoad === true);
      const exported = "exports.API = '/api';";

      it.each([
        ['a declared function', `function require(spec) {}\nrequire('./x');\n${exported}`],
        ['a variable', `const require = makeRequire();\nrequire('./x');\n${exported}`],
        ['a parameter', `function wrap(require) { require('./x'); }\nwrap(load);\n${exported}`],
        ['an import', `import { require } from './r';\nrequire('./x');\n${exported}`],
        ['a catch parameter', `try {} catch (require) { require('./x'); }\n${exported}`],
        ['a class', `class require {}\nrequire('./x');\n${exported}`],
        [
          'a reference to a declared function',
          `function require() {}\nconst load = require;\n${exported}`,
        ],
      ])('reads %s named require as no module load', (_label, source) => {
        expect(afterLoad(source)).toEqual([false]);
      });

      it.each([
        ['a call to a declared function', `function require(spec) {}\nrequire('./x');`],
        ['a reference to a declared function', `function require() {}\nconst load = require;`],
        ['a call to a parameter', `function wrap(require) { require('./x'); }`],
      ])('lists no dependency for %s, and leaves the list known', (_label, source) => {
        const parser = new Parser();
        parser.setLanguage(grammar);
        const file = extractParsedFile(
          provider,
          source,
          filePath,
          undefined,
          parser.parse(source),
        )!;
        expect(snapshotDependencies(file)).toEqual([]);
      });

      it('leaves the list unknown after a call to the loader that no import records', () => {
        const parser = new Parser();
        parser.setLanguage(grammar);
        const source = `function wrap(load) { load(require); }`;
        const file = extractParsedFile(
          provider,
          source,
          filePath,
          undefined,
          parser.parse(source),
        )!;
        expect(snapshotDependencies(file)).toBeUndefined();
      });

      it.each([
        ['a call', `require('./x');\n${exported}`],
        ['a call in a function', `function load() { require('./x'); }\nload();\n${exported}`],
        ['a reference', `const load = require;\n${exported}`],
        ['a call beside a local function', `function other() {}\nrequire('./x');\n${exported}`],
      ])('still marks an export that follows %s of the loader', (_label, source) => {
        expect(afterLoad(source)).toEqual([true]);
      });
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
      { label: 'a whole-module value', source: `module.exports = '/api';` },
      { label: 'a member named default', source: `exports.default = '/api';` },
      { label: 'a key named default', source: `module.exports = { default: '/api' };` },
      {
        label: 'members of a non-object replacement',
        source: `module.exports = app;\nmodule.exports.API = '/api';`,
      },
      { label: 'a parenthesized assignment', source: `(module.exports.API = '/api');` },
      { label: 'assignments in a sequence', source: `exports.API = '/api', exports.V2 = '/v2';` },
      { label: 'a chained assignment', source: `exports.a = exports.b = '/api';` },
      {
        label: 'an assignment inside another',
        source: `exports.API = (exports.API = '/inner', '/outer');`,
      },
      { label: 'a write through this', source: `exports.API = '/api';\nthis.API = '/other';` },
      {
        label: 'a write through an arrow that keeps this',
        source: `exports.API = '/api';\nconst reset = () => { this.API = '/other'; };`,
      },
      {
        label: 'a write through arguments',
        source: `exports.API = '/api';\narguments[0].API = '/other';`,
      },
      { label: 'a call to eval', source: `exports.API = '/api';\neval(code);` },
      { label: 'an early return', source: `if (skip) return;\nexports.API = '/api';` },
      {
        label: 'a destructured exports',
        source: `({ exports } = { exports: {} });\nexports.API = '/detached';`,
      },
      {
        label: 'a write through require',
        source: `exports.API = '/api';\nrequire('./self').API = '/other';`,
      },
      { label: 'an undefined whole-module value', source: `module.exports = undefined;` },
      {
        label: 'this written in a member name',
        source: `exports.API = '/api';\nconst model = { [(this.API = '/other')]() {} };`,
      },
      {
        label: 'this taken for a member name',
        source: `exports.API = '/api';\nclass Model { [this]() {} }`,
      },
      {
        label: 'arguments written in a member name',
        source: `exports.API = '/api';\nclass Model { [(arguments[0].API = '/other')]() {} }`,
      },
      {
        label: 'this written in a decorator',
        source: `exports.API = '/api';\nclass Model { @register((this.API = '/other')) load() {} }`,
      },
      { label: 'a member of another object', source: `const API = '/api';\nsettings.API = API;` },
    ])('lists no CommonJS base for $label', ({ source }) => {
      expect(context(source).context.urlConstants()).toEqual([]);
    });

    it('lists a name under neither form when an `export` and CommonJS both give it', () => {
      // Which of the two holds depends on how the file is compiled and run.
      const constants = (source: string) =>
        context(source)
          .context.urlConstants()
          .map((constant) => `${constant.exportedNames.join(',')} ${constant.path}`)
          .sort();
      expect(constants("export const API = '/api';\nexports.API = '/v2';")).toEqual([]);
      expect(constants("export const API = '/api';\nexports.API = compute();")).toEqual([]);
      expect(constants("export const API = '/api';\nif (legacy) exports.API = '/v2';")).toEqual([]);
      // Two names, one from each form.
      expect(constants("export const API = '/api';\nexports.V2 = '/v2';")).toEqual([
        'API /api',
        'V2 /v2',
      ]);
      // A replacement of `module.exports` drops what an `export` declared.
      expect(constants("export const API = '/api';\nmodule.exports = { V2: '/v2' };")).toEqual([
        'V2 /v2',
      ]);
      expect(constants("export default '/api';\nmodule.exports = { V2: '/v2' };")).toEqual([
        'V2 /v2',
      ]);
      expect(constants("export default '/api';\nexports.default = '/v2';")).toEqual([]);
      expect(
        context("export const API = '/api';\nexports.API = '/v2';").context.reexports(),
      ).toEqual([{ filePath, exportedName: 'API' }]);
    });

    it('reads only a `const` from a file with a parse error', () => {
      const broken = '\nconst = ;';
      const constants = (source: string) =>
        context(source + broken)
          .context.urlConstants()
          .map((constant) => `${constant.exportedNames.join(',')} ${constant.path}`);
      expect(constants("export const API = '/api';")).toEqual(['API /api']);
      // Recovered syntax may hide a write to these, or join two statements.
      expect(constants("export let API = '/api';")).toEqual([]);
      expect(constants("export var API = '/api';")).toEqual([]);
      expect(constants("export default '/api';")).toEqual([]);
      expect(constants("exports.API = '/api';")).toEqual([]);
      expect(constants("const ROOT = '/api';\nexport const API = `${ROOT}/v1`;")).toEqual([
        'API /api/v1',
      ]);
      expect(constants("let ROOT = '/api';\nexport const API = `${ROOT}/v1`;")).toEqual([]);
      expect(baseOf(`const API = '/api';${broken}\n${use}`)).toEqual(path('/api'));
      expect(baseOf(`var API = '/api';${broken}\n${use}`)).toBeUndefined();
      // The write the grammar does not parse: without the rule, `/kb` is listed.
      expect(
        context("let B = '/kb';\n[(B)] = ['/w'];\nexport { B as API };").context.urlConstants(),
      ).toEqual([]);
    });

    it('declines a base where `with` decides what a name reads', () => {
      // Not a module, where `with` is a syntax error.
      expect(baseOf("const API = '/api';\nwith (config) {\n  " + use + '\n}')).toBeUndefined();
    });

    it('declines a destructured parameter that has a default of its own', () => {
      const load = (parameter: string) =>
        `function load(${parameter}) { const API = \`\${host}/v1\`; return request(\`\${API}/users\`); }`;
      expect(baseOf(load("{ host = '/api' }"))).toBeUndefined();
      expect(baseOf(load("[host = '/api']"))).toBeUndefined();
      expect(baseOf(load('{ host }'))).toEqual(path('/v1'));
    });

    it('declines a base destructured from a require below the request', () => {
      const required = "const { API } = require('./constants');";
      expect(baseOf(`${use}\n${required}`)).toBeUndefined();
      // A function runs after the module body, as for a constant declared below it.
      expect(baseOf(`function load() { return ${use} }\n${required}`)).toEqual({
        kind: 'import',
        specifier: './constants',
        importedName: 'API',
      });
      expect(baseOf(`${required}\n${use}`)).toEqual({
        kind: 'import',
        specifier: './constants',
        importedName: 'API',
      });
      // A dynamic import is a call too.
      const imported = "const { API } = await import('./constants');";
      expect(baseOf(`${use}\n${imported}`)).toBeUndefined();
      expect(baseOf(`${imported}\n${use}`)).toEqual({
        kind: 'import',
        specifier: './constants',
        importedName: 'API',
      });
    });

    it('declines an imported base in a file that calls eval', () => {
      const imported = "import { API } from './constants';\n";
      expect(baseOf(imported + use)).toEqual({
        kind: 'import',
        specifier: './constants',
        importedName: 'API',
      });
      expect(baseOf(`${imported}eval(code);\n${use}`)).toBeUndefined();
    });

    it('lists a default export of a name only where the name is readable', () => {
      const constants = (source: string) => context(source).context.urlConstants();
      const listed = [{ filePath, exportedNames: ['default'], path: '/api' }];
      expect(constants("const API = '/api';\nexport default API;")).toEqual(listed);
      expect(constants("var API = '/api';\nexport default (API);")).toEqual(listed);
      // The statement reads the binding where it stands: undefined, or an error.
      expect(constants("export default API;\nvar API = '/api';")).toEqual([]);
      expect(constants("export default API;\nconst API = '/api';")).toEqual([]);
      // `export { API }` exports the binding, which holds its value once imported.
      expect(constants("export { API };\nconst API = '/api';")).toEqual([
        { filePath, exportedNames: ['API'], path: '/api' },
      ]);
    });

    it.each([
      {
        label: 'a var declared in a branch',
        source: "if (flag) {\n  var API = '/api';\n}\nexport { API };",
      },
      { label: 'a file that calls eval', source: "export const API = '/api';\neval(code);" },
      { label: 'a default value beside eval', source: "eval(code);\nexport default '/api';" },
      { label: 'a CommonJS export beside eval', source: "eval(code);\nexports.API = '/api';" },
    ])('lists no base for $label', ({ source }) => {
      expect(context(source).context.urlConstants()).toEqual([]);
    });

    it('marks a CommonJS forward the module is not shown to end with', () => {
      const required = "const { API } = require('./constants');\n";
      const forward = {
        filePath,
        exportedName: 'API',
        from: { specifier: './constants', importedName: 'API' },
      };
      const records = (source: string) => context(required + source).context.reexports();
      expect(records('module.exports = { API };')).toEqual([forward]);
      expect(records('module.exports.API = API;')).toEqual([forward]);
      expect(records('exports.API = API;')).toEqual([forward]);
      const loose = [{ ...forward, loose: true }];
      expect(records('if (flag) exports.API = API;')).toEqual(loose);
      expect(records('flag && (module.exports.API = API);')).toEqual(loose);
      expect(records('function late() { exports.API = API; }')).toEqual(loose);
      expect(records('exports.API = API;\nmodule.exports = {};')).toEqual(loose);
      // The value assigned last is a local export, where the walk ends.
      expect(records('exports.API = API;\nmodule.exports.API = fallback();')).toEqual([
        ...loose,
        { filePath, exportedName: 'API' },
      ]);
      expect(records('exports.API = API;\nregister(module);')).toEqual(loose);
      expect(records('exports.API = API;\neval(code);')).toEqual(loose);
      // No export named `default` is read from CommonJS, by a forward either.
      expect(records('exports.default = API;')).toEqual([
        { ...forward, exportedName: 'default', loose: true },
      ]);
    });

    it('marks loose the forward a later assignment of the name replaces', () => {
      const records = context(
        "const { API, OTHER } = require('./constants');\nexports.API = API;\nexports.API = OTHER;",
      ).context.reexports();
      const from = (importedName: string) => ({ specifier: './constants', importedName });
      expect(records).toContainEqual({ filePath, exportedName: 'API', from: from('OTHER') });
      expect(records).toContainEqual({
        filePath,
        exportedName: 'API',
        from: from('API'),
        loose: true,
      });
    });

    it('tells an `export` from a CommonJS assignment by where each stands', () => {
      const required = "const { API } = require('./constants');\n";
      const forward = {
        filePath,
        exportedName: 'API',
        from: { specifier: './constants', importedName: 'API' },
      };
      const records = (source: string) =>
        context(source)
          .context.reexports()
          .filter((entry) => entry.exportedName === 'API');
      // `eval` leaves every CommonJS forward loose; an `export` stays shown.
      const unknown = '\neval(code);';
      for (const assignment of [
        // An `export` statement on the line above, and one on the line below.
        'export const above = 1;\nmodule.exports.API = API;\nexport const below = 1;',
        // On the same line, after an `export` statement and before one.
        'export const before = 1;module.exports.API = API;',
        'module.exports.API = API; export const after = 1;',
      ])
        expect(records(required + assignment + unknown)).toEqual([{ ...forward, loose: true }]);
      expect(records(`export { API } from './constants';${unknown}`)).toEqual([forward]);
      expect(records(`export {\n  API,\n} from './constants';${unknown}`)).toEqual([forward]);
      // The `export` declares what the assignment in a branch only may give.
      expect(
        records(`${required}export { API } from './constants';\nif (flag) exports.API = API;`),
      ).toEqual([forward]);
    });

    it('takes `export * as` for a local export, and a namespace import for none', () => {
      expect(context("export * as API from './other';").context.reexports()).toEqual([
        { filePath, exportedName: 'API' },
      ]);
      expect(context("import * as api from './api';\nrequest(api);").context.reexports()).toEqual(
        [],
      );
    });

    it('records an `export *` as a forward that is shown, never a loose one', () => {
      // A star forward names no binding the module could assign again, so no later statement
      // leaves it loose: the walk of a constant never meets a loose star candidate beside a
      // shown one, and the loose forwards it skips are named exports (`exports.API = API`).
      const star = { filePath, exportedName: '*', from: { specifier: './a', importedName: '*' } };
      for (const rest of [
        '',
        'module.exports = {};',
        'if (flag) exports.API = API;',
        "const { API } = require('./b');\nif (flag) exports.API = API;",
        'register(module);',
        'eval(code);',
        'function late() { exports.API = 1; }',
      ]) {
        const records = context(`export * from './a';\n${rest}`).context.reexports();
        expect(records.filter((record) => record.exportedName === '*')).toEqual([star]);
      }
    });

    it('marks loose the forward of a binding the file may give another value', () => {
      const forward = {
        filePath,
        exportedName: 'API',
        from: { specifier: './constants', importedName: 'API' },
      };
      const records = (source: string) => context(source).context.reexports();
      const required = "{ API } = require('./constants');";
      expect(records(`const ${required}\nmodule.exports = { API };`)).toEqual([forward]);
      const loose = [{ ...forward, loose: true }];
      expect(
        records(`let ${required}\nif (legacy) API = '/legacy';\nmodule.exports = { API };`),
      ).toEqual(loose);
      expect(records(`let ${required}\nAPI += '/v2';\nexports.API = API;`)).toEqual(loose);
      // The assignment runs before the `require`, or the `require` may not run.
      expect(records(`exports.API = API;\nvar ${required}`)).toEqual(loose);
      expect(records(`if (ready) {\n  var ${required}\n}\nexports.API = API;`)).toEqual(loose);
    });

    it.each([
      {
        label: 'a write through a module required whole',
        source: "exports.API = '/a';\nconst self = require('./self');\nself.API = '/b';",
      },
      {
        label: 'a member of a require appended to',
        source: "exports.API = '/a';\nrequire('./self').API += '/b';",
      },
      {
        label: 'a member of a require counted up',
        source: "exports.API = '/a';\nrequire('./self').count++;",
      },
      {
        label: 'Object.assign on a require',
        source: "exports.API = '/a';\nObject.assign(require('./self'), { API: '/b' });",
      },
      {
        label: 'a pattern that writes through a require',
        source: "exports.API = '/a';\n[require('./self').API] = ['/b'];",
      },
      {
        label: 'an entry of require.cache',
        source: "exports.API = '/a';\nrequire.cache[__filename].exports = { API: '/b' };",
      },
      {
        label: 'a property written with an escape',
        source: "exports.API = '/a';\nexports.\\u0041PI = '/b';",
      },
      {
        label: 'a prototype given as a member',
        source: "module.exports = { __proto__: '/api' };",
      },
    ])('lists no CommonJS base beside $label', ({ source }) => {
      expect(context(source).context.urlConstants()).toEqual([]);
    });

    it('reads a require the file only resolves or reads from', () => {
      const listed = [{ filePath, exportedNames: ['API'], path: '/a' }];
      const constants = (source: string) => context(source).context.urlConstants();
      expect(constants("exports.API = '/a';\nconst root = require.resolve('./root');")).toEqual(
        listed,
      );
      expect(constants("exports.API = '/a';\nconst { name } = require('./package');")).toEqual(
        listed,
      );
      expect(constants("const config = require('./config');\nexports.API = '/a';")).toEqual(listed);
    });

    it('gives one record for an export read two ways, the one that is shown', () => {
      const forward = {
        filePath,
        exportedName: 'API',
        from: { specifier: './constants', importedName: 'API' },
      };
      const records = (source: string) => context(source).context.reexports();
      expect(records("import { API } from './constants';\nexport { API };")).toEqual([forward]);
      expect(
        records("export { API } from './constants';\nexport { API } from './constants';"),
      ).toEqual([forward]);
      // The `export` declares what the conditional assignment only may give.
      expect(
        records(
          "import { API } from './constants';\nexport { API };\nif (flag) exports.API = API;",
        ),
      ).toEqual([forward]);
      expect(records("export const API = '/api';\nexports.API = API;")).toEqual([
        { filePath, exportedName: 'API' },
      ]);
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

describe('TypeScript only: the path of a URL base', () => {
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

  it('declines a part an import alias names', () => {
    expect(baseOf('import ROOT = Config.api;\nconst API = `${ROOT}/v1`;\n' + use)).toBeUndefined();
    expect(baseOf('import API = Config.api;\n' + use)).toBeUndefined();
  });

  it('reads a name by the namespace block that holds it', () => {
    const outer = "const API = '/api';\n";
    // The member of the block the request is in.
    expect(baseOf(`${outer}namespace Legacy { export const API = '/v2'; ${use} }`)).toEqual(
      path('/v2'),
    );
    // Another block of a namespace exports the name: the blocks of one
    // namespace share their exports, so the outer constant may not be read.
    expect(
      baseOf(`${outer}namespace Legacy { export const API = '/v2'; }\nnamespace Legacy { ${use} }`),
    ).toBeUndefined();
    expect(
      baseOf(
        `${outer}namespace Legacy { export const API = '/v2'; }\nnamespace Legacy { const V1 = \`\${API}/v1\`; request(\`\${V1}/users\`); }`,
      ),
    ).toBeUndefined();
    // A member that is not exported stays in its block.
    expect(
      baseOf(`${outer}namespace Legacy { const API = '/v2'; }\nnamespace Legacy { ${use} }`),
    ).toEqual(path('/api'));
    expect(baseOf(`${outer}namespace Legacy { export const API = '/v2'; }\n${use}`)).toEqual(
      path('/api'),
    );
  });

  it('reads a local base when another namespace exports its own base', () => {
    const source = `namespace First { export const API = '/first'; }
      namespace Second { const API = '/second'; ${use} }`;
    expect(baseOf(source)).toEqual(path('/second'));
  });

  it('keeps a module binding visible inside an unrelated namespace', () => {
    const source =
      "export {}; const API='/module'; namespace Other { export const API='/foreign'; } namespace Client { function send() { request(`${API}/users`); } }";
    expect(baseOf(source)).toEqual(path('/module'));
  });

  it('declines a namespace member the namespace object can be assigned through', () => {
    const member = (kind: string) =>
      `namespace Config {\n  export ${kind} API = '/api';\n  export const load = () => ${use}\n}`;
    expect(baseOf(member('const'))).toEqual(path('/api'));
    // `Config.API = '/v2'` assigns it.
    expect(baseOf(member('let'))).toBeUndefined();
    expect(baseOf(member('var'))).toBeUndefined();
  });

  it('declines a base declared below a decorator that requests through it', () => {
    expect(
      baseOf("@register(request(`${API}/users`))\nclass Client {}\nvar API = '/api';"),
    ).toBeUndefined();
  });

  it('resolves a wrapper behind a barrel by the same records', () => {
    // `http.ts` declares the wrapper `request`; `app.ts` imports it from the barrel.
    const wrapper: FetchWrapperDef = {
      filePath: 'http.ts',
      functionName: 'request',
      definitionId: 'request',
      bindingId: 'request',
      moduleScope: true,
      exportedNames: ['request'],
      seed: true,
      forwardsUrl: false,
      forwardsTo: [],
    };
    const call: FetchWrapperCall = {
      filePath: 'app.ts',
      functionName: 'request',
      target: { kind: 'import', specifier: './barrel', importedName: 'request' },
      fetchURL: '/users',
      lineNumber: 1,
      callPosition: { row: 0, column: 0 },
    };
    const through = (barrel: string) =>
      resolveFetchWrapperTargets(
        [wrapper],
        [call],
        (_fromFile, specifier) => [specifier === './barrel' ? 'client.ts' : 'http.ts'],
        context(barrel).context.reexports(),
      ).calls[0].target;
    const followed = { kind: 'resolved-import', filePath: 'http.ts', importedName: 'request' };
    const shadowed = { kind: 'resolved-import', filePath: 'client.ts', importedName: 'request' };
    const star = "export * from './http';\n";
    expect(through(star)).toEqual(followed);
    // An export of the barrel shadows the star: a class, a module under that name.
    expect(through(`${star}export class request {}`)).toEqual(shadowed);
    expect(through(`export * as request from './other';\n${star}`)).toEqual(shadowed);
    // A type and a member of a namespace are no export of that name.
    expect(through(`${star}export type { request } from './types';`)).toEqual(followed);
    expect(through(`${star}export interface request {}`)).toEqual(followed);
    expect(through(`namespace Legacy {\n  export const request = 1;\n}\n${star}`)).toEqual(
      followed,
    );
  });

  it('takes an exported class or enum for a local export, and no type', () => {
    const names = (source: string) =>
      context(source)
        .context.reexports()
        .map((entry) => entry.exportedName);
    expect(names('export class API {}')).toEqual(['API']);
    expect(names('export abstract class API {}')).toEqual(['API']);
    expect(names('export enum API { A }')).toEqual(['API']);
    // A type is erased: it shadows no value a star export gives the name.
    expect(names('export interface API {}')).toEqual([]);
    expect(names('export type API = string;')).toEqual([]);
  });

  it('takes a namespace, an import alias and an ambient value for local exports', () => {
    const names = (source: string) =>
      context(source)
        .context.reexports()
        .map((entry) => entry.exportedName);
    expect(names('export namespace Config {}')).toEqual(['Config']);
    expect(names('export module Legacy {}')).toEqual(['Legacy']);
    // `export namespace A.B {}` exports `A`.
    expect(names('export namespace A.B {}')).toEqual(['A']);
    expect(names('export import API = Config.api;')).toEqual(['API']);
    expect(names('export declare const API: string;')).toEqual(['API']);
    expect(names('export declare function load(): void;')).toEqual(['load']);
    expect(names('export declare namespace Ambient {}')).toEqual(['Ambient']);
    // An export written in `declare global` is a member of that block, as one
    // written in a namespace is, whichever keyword opens it.
    expect(names('declare global { export const API: string; }')).toEqual([]);
    expect(names("module Legacy { export const API = '/api'; }")).toEqual([]);
    expect(names('namespace Config { export namespace API {} }')).toEqual([]);
  });

  it('lists no base for a type of the same name, nor for a type-only export', () => {
    const constants = (source: string) => context(source).context.urlConstants();
    const records = (source: string) => context(source).context.reexports();
    const listed = [{ filePath: 'client.ts', exportedNames: ['API'], path: '/api' }];
    expect(constants("const API = '/api';\nexport { API };")).toEqual(listed);
    for (const source of [
      "const API = '/api';\nexport interface API {}",
      "const API = '/api';\nexport type API = string;",
      "const API = '/api';\nexport type { API };",
      "const API = '/api';\nexport { type API };",
      'export declare const API: string;',
    ])
      expect(constants(source)).toEqual([]);
    expect(records("const API = '/api';\nexport type { API };")).toEqual([]);
    expect(records("const API = '/api';\nexport { type API };")).toEqual([]);
  });

  it('reads the CommonJS exports beside a member name an abstract class computes', () => {
    const source = [
      "exports.API = '/api';",
      'function model() {',
      '  abstract class Base { [this.name]() {} }',
      '  return Base;',
      '}',
    ].join('\n');
    expect(context(source).context.urlConstants()).toEqual([
      { filePath: 'client.ts', exportedNames: ['API'], path: '/api' },
    ]);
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

describe('readUrlBasePath', () => {
  const parser = new Parser();
  parser.setLanguage(JavaScript);
  /** The expression of the last statement of the source, read in a scope that binds `values`. */
  const read = (source: string, values = new Map<string, Parser.SyntaxNode>()) => {
    const scope: UrlBaseScope = {
      binding: (name) => {
        const value = values.get(name.text);
        return value && { id: name.text, value };
      },
      assignsThrough: () => false,
      readsEnvironmentOnly: () => true,
    };
    return readUrlBasePath(parser.parse(source).rootNode.lastNamedChild?.firstNamedChild, scope);
  };

  it('takes for an origin no name that loads or evaluates code, nor one written with an escape', () => {
    // Nothing is bound: every name is a global.
    expect(read("(getOrigin() + '/api');")).toBe('/api');
    expect(read("(require('./config') + '/api');")).toBeUndefined();
    expect(read("(eval(code) + '/api');")).toBeUndefined();
    expect(read("(\\u0068ost + '/api');")).toBeUndefined();
  });

  it('ends on names a scope binds to each other', () => {
    const source = "var a = b;\nvar b = a;\n(a.env.API_URL || '/api');";
    const [a, b] = parser
      .parse(source)
      .rootNode.descendantsOfType('variable_declarator')
      .flatMap((declarator) => declarator.childForFieldName('value') ?? []);
    expect(
      read(
        source,
        new Map([
          ['a', a],
          ['b', b],
        ]),
      ),
    ).toBeUndefined();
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
    { label: 'a block comment after the name', url: '`${API /* } */}/users`' },
    { label: 'a block comment before the name', url: '`${/* } */ API}/users`' },
    { label: 'a line comment after the name', url: '`${API // }\n}/users`' },
  ])('names the identifier of a substitution with $label that holds a brace', ({ url }) => {
    expect(nameOf(url)).toBe('API');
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

describe('urlBaseLabel', () => {
  it.each([
    { label: 'a bare template', url: '${API}/users', expected: 'API' },
    { label: 'a quoted template', url: '`${API}/users`', expected: 'API' },
    { label: 'spaces in the substitution', url: '`${ API }/users`', expected: 'API' },
    { label: 'a member', url: '${config.api}/users', expected: 'config.api' },
    { label: 'a name of one letter', url: '${A}/users', expected: 'A' },
  ])('names what opens $label', ({ url, expected }) => {
    expect(urlBaseLabel(url)).toBe(expected);
  });

  it.each([
    { label: 'a literal path', url: '/users' },
    { label: 'a quoted literal path', url: '`/users`' },
    { label: 'an interpolation that is not leading', url: '/users/${id}' },
    { label: 'text before the substitution', url: 'x${API}/users' },
    { label: 'an unclosed substitution', url: '${API/users' },
    { label: 'an empty URL', url: '' },
  ])('names nothing for $label', ({ url }) => {
    expect(urlBaseLabel(url)).toBeUndefined();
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
    {
      label: 'a query that holds dots',
      url: '${API}/users?next=/../admin',
      expected: '/api/users?next=/../admin',
    },
    {
      label: 'a fragment that holds dots',
      url: '${API}/users#/../admin',
      expected: '/api/users#/../admin',
    },
    {
      label: 'dots inside an interpolation',
      url: '`${API}/files/${dir + "/../x"}`',
      expected: '`/api/files/${dir + "/../x"}`',
    },
    {
      label: 'dots inside a nested template',
      url: '`${API}/files${q ? `?next=/../${q}` : ""}`',
      expected: '`/api/files${q ? `?next=/../${q}` : ""}`',
    },
    {
      label: 'a dollar sign in the path',
      url: '${API}/cost$/users',
      expected: '/api/cost$/users',
    },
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
    { label: 'a parent segment an interpolation ends', url: '`${API}/..${suffix}`' },
    { label: 'a parent segment after an interpolation', url: '`${API}/${dir}/../admin`' },
    { label: 'a parent segment before a backslash', url: '${API}/..\\admin' },
    { label: 'a parent segment after a dollar sign', url: '${API}/cost$/../admin' },
    { label: 'a unicode escape of a slash', url: '`${API}/foo\\u002fadmin`' },
    { label: 'a braced unicode escape of a slash', url: '`${API}/foo\\u{2f}admin`' },
    { label: 'a hexadecimal escape of a slash', url: '`${API}/foo\\x2fadmin`' },
    { label: 'an escaped slash', url: '`${API}/foo\\/admin`' },
    { label: 'an escaped dot', url: '`${API}/\\x2e\\x2e/admin`' },
    { label: 'an escaped question mark', url: '`${API}/foo\\?x/../admin`' },
    { label: 'an escaped hash', url: '`${API}/foo\\#x/../admin`' },
    { label: 'a line continuation', url: '`${API}/foo\\\nadmin`' },
    { label: 'an escape after a substitution', url: '`${API}/${dir}\\u002f../admin`' },
    { label: 'a parent segment after a brace', url: '${API}/a{b/../admin' },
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

// A substitution is code: the `}` that ends it is the one the syntax closes, whatever strings,
// templates, comments or regular expressions inside it hold. Node evaluates each template below
// to a URL whose `..` segment the request resolves, so a guard that lost the text after a
// brace inside the substitution would splice the base into a path the request does not take.
describe('a substitution that holds a brace of its own', () => {
  const SUBSTITUTIONS = [
    ['a double-quoted string', 'dir + "{"'],
    ['a single-quoted string', "dir + '{'"],
    ['a template string', 'dir + `{`'],
    ['a closing brace in a string', 'dir + "}"'],
    ['a string with an escaped quote', String.raw`dir + "\"{"`],
    ['a nested template with its own substitution', 'dir + `${"{"}-${dir}`'],
    ['a block comment', 'dir /* { */'],
    ['a line comment', 'dir // {\n'],
    ['a regular expression', 'dir.replace(/[{]/g, "")'],
    ['a regular expression with a quote', 'dir.replace(/"{/g, "")'],
    ['a division', '(dir.length / 2) + "{" + (dir.length / 3)'],
    ['an object literal', '({ a: dir }).a'],
    // A slash after a keyword that cannot end an operand starts a regular expression. A word that is
    // a name in one program (`of`, `yield`, `await`) leaves it undecided: see the describe block below.
    ['a regular expression after return', '(() => { return /}/.test(dir) })()'],
    ['a regular expression after typeof', 'typeof /}/'],
    [
      'a regular expression after instanceof',
      '(() => { try { return dir instanceof /}/ } catch { return 1 } })()',
    ],
    ['a regular expression after in', "'lastIndex' in /}/"],
    ['a regular expression after new', "new /}/.constructor('a').source"],
    ['a regular expression after delete', 'delete /}/.member'],
    ['a regular expression after void', 'void /}/'],
    [
      'a regular expression after throw',
      '(() => { try { throw /}/ } catch (error) { return error.flags.length } })()',
    ],
    [
      'a regular expression after case',
      '(() => { switch (dir) { case /}/.source: return 1 } return 2 })()',
    ],
    ['a regular expression after do', '(() => { do /}/.test(dir); while (false); return 1 })()'],
    [
      'a regular expression after else',
      '(() => { if (dir) return 1; else /}/.test(dir); return 2 })()',
    ],
    // A name that is no keyword, or a member called like one, ends an operand: the slash divides.
    ['a division after a member called return', '({ return: 4 }).return / 2 + "}"'],
    [
      'a division after a name that starts like a keyword',
      '(() => { const returned = 4; return returned / 2 + "}" })()',
    ],
    [
      'a regular expression after a division',
      '(() => { const x = 4; return x / /}/.source.length + "}" })()',
    ],
    // A line break after these ends the statement: the slash that follows starts a regular expression.
    [
      'a regular expression on the line after break',
      '(() => { for (;;) { break\n/}/.test(dir) } return 1 })()',
    ],
    [
      'a regular expression on the line after continue',
      '(() => { let n = 0; while (n++ < 1) { continue\n/}/.test(dir) } return 1 })()',
    ],
    ['a regular expression on the line after debugger', '(() => { debugger\n/}/.test(dir) })()'],
    ['a regular expression after a spread', '[.../}/.exec("}")].length'],
    ['a regular expression after extends', '(class extends /}/.constructor {}).name'],
    // A name is read by code point, so a character beyond the Basic Multilingual Plane keeps it whole.
    [
      'a division after a name with an astral character that starts like a keyword',
      '(() => { const \u{10400}return = 4; return \u{10400}return / 2 + "}" })()',
    ],
    [
      'a division after a name with an astral character that ends it',
      '(() => { const a\u{10428} = 4; return a\u{10428} / 2 + "}" })()',
    ],
    [
      'a division after a name written with an escape',
      String.raw`(() => { const \u{62} = 4; return \u{62} / 2 + "}" })()`,
    ],
    [
      'a division after a name written with an escape that spells a keyword',
      String.raw`(() => { const \u0069n\u0074 = 4; return \u0069n\u0074 / 2 + "}" })()`,
    ],
    ['a division after a member called of', '({ of: 4 }).of / 2 + "}"'],
    ['a division after a member called yield', '({ yield: 4 }).yield / 2 + "}"'],
    [
      'a division after a private name called like a keyword',
      '(new (class { #in = 4; m() { return this.#in / 2 + "}" } })).m()',
    ],
  ] as const;

  const evaluate = (template: string): string =>
    new Function('API', 'dir', `return ${template};`)('https://host.example/api', 'd') as string;

  it.each(SUBSTITUTIONS)('declines a parent segment after %s', (_label, expression) => {
    const template = `\`\${API}/files/\${${expression}}/../admin\``;
    // The request resolves `..` against the segment before it: it reaches /api/files/admin.
    expect(new URL(evaluate(template)).pathname).toMatch(/^\/api\/files\/(?!.*\.\.)/);
    expect(withUrlBasePath(template, '/api')).toBeUndefined();
  });

  it.each(SUBSTITUTIONS)('splices the base into a path that follows %s', (_label, expression) => {
    const template = `\`\${API}/files/\${${expression}}/x\``;
    expect(new URL(evaluate(template)).pathname).toMatch(/^\/api\/files\/.*\/x$/);
    expect(withUrlBasePath(template, '/api')).toBe(`\`/api/files/\${${expression}}/x\``);
  });

  it.each(SUBSTITUTIONS)('reads %s as one parameter of the route', (_label, expression) => {
    const template = `\`/files/\${${expression}}/x/\${dir}\``;
    expect(normalizeFetchURL(template)).toBe('/files/[param]/x/[param]');
  });

  it('reads templates nested within the bound and declines those beyond it', () => {
    const nested = (levels: number): string => {
      let expression = 'dir';
      for (let level = 0; level < levels; level++) expression = '`${' + expression + '}`';
      return expression;
    };
    const within = '`${API}/f/${' + nested(8) + '}/x`';
    expect(withUrlBasePath(within, '/api')).toBe('`/api/f/${' + nested(8) + '}/x`');
    expect(withUrlBasePath('`${API}/f/${' + nested(500) + '}/x`', '/api')).toBeUndefined();
  });

  it('declines a template whose substitution does not close', () => {
    expect(withUrlBasePath('`${API}/files/${dir + "}"/../admin`', '/api')).toBeUndefined();
  });
});

// The substitution a URL opens with ends where its syntax ends, as any other one does: the first
// `}` is no delimiter. Node evaluates each template to the base followed by the rest of the path.
describe('a leading substitution that holds a brace of its own', () => {
  const LEADING = [
    ['an object literal', 'make({ x: 1 })'],
    ['a closing brace in a string', 'make("}")'],
    ['a block comment', 'API /* } */'],
    ['a block comment before the name', '/* } */ API'],
    ['a line comment', 'API // }\n'],
    ['a nested template', 'make(`${"}"}`)'],
    ['a regular expression', 'API.replace(/}/, "")'],
    ['a regular expression after return', '(() => { return /}/.test(API) ? API : API })()'],
  ] as const;
  const evaluate = (template: string): string =>
    new Function('API', 'make', `return ${template};`)('/api', () => '/api') as string;
  const templateOf = (expression: string): string => `\`\${${expression}}/users?next=}\``;

  it.each(LEADING)('splices the base into a URL that opens with %s', (_label, expression) => {
    expect(evaluate(templateOf(expression))).toBe('/api/users?next=}');
    expect(withUrlBasePath(templateOf(expression), '/base')).toBe('`/base/users?next=}`');
  });

  it.each(LEADING)('names what a URL that opens with %s opens with', (_label, expression) => {
    expect(urlBaseLabel(templateOf(expression))).toBe(expression.trim());
  });

  it.each(LEADING)(
    'strips %s as the base of a request the normalizer reads',
    (_label, expression) => {
      expect(normalizeFetchURL(templateOf(expression))).toBe('/users');
    },
  );

  it('leaves a leading substitution that never closes alone', () => {
    expect(withUrlBasePath('`${make({ x: 1 })/users`', '/base')).toBeUndefined();
    expect(urlBaseLabel('`${make({ x: 1 })/users`')).toBeUndefined();
    expect(normalizeFetchURL('`${make({ x: 1 })/users`')).toBeNull();
  });
});

// A brace that closes a literal inside the substitution does not close the substitution: only the
// brace that brings the count back to zero does. Node evaluates each template to `1/path`, so the
// substitution ends at the last `}` before `/path`.
describe('the end of a substitution that closes a brace of its own', () => {
  it.each([
    ['an object literal read through a member', '${({x: 1}).x}/path'],
    ['an object nested in an object', '${({a: {b: 1}}).a.b}/path'],
    ['an object in an array', '${[{x: 1}][0].x}/path'],
    ['an object returned from a function body', '${(() => { return {x: 1}; })().x}/path'],
  ])('ends %s at its own closing brace', (_label, template) => {
    expect(new Function(`return \`${template}\`;`)()).toBe('1/path');
    expect(templateSubstitutionEnd(template, 1)).toBe(template.lastIndexOf('}/path'));
  });
});

// A slash after `)`, `]` or `}` is a division in `(a) / b` and the start of a regular expression
// in `if (a) /b/.test(c)`: the text alone does not tell. Both readings are scanned, and text they
// delimit differently is declined, never cut at an end only one of them gives.
describe('a slash the text alone cannot read', () => {
  const evaluate = (template: string): unknown =>
    new Function('API', 'dir', `return ${template};`)('/api', 'd');
  const AMBIGUOUS = [
    [
      'a regular expression after the condition of an if',
      '(() => { if (dir) /}/.test(dir); return 1 })()',
    ],
    ['a division after a parenthesis', '(dir.length) / 2 + "}"'],
    ['a division after a bracket', '[dir.length][0] / 2 + "}"'],
    ['a division after an object literal', '({ a: 1 } / 2 + "}")'],
    ['a division after a decrement', '(() => { let n = 1; return n-- / 2 + "}" })()'],
    ['a division after an increment', '(() => { let n = 1; return n++ / 2 + "}" })()'],
  ] as const;

  it.each(AMBIGUOUS)('declines %s that more text follows', (_label, expression) => {
    const template = `\`\${API}/files/\${${expression}}/x\``;
    expect(evaluate(template)).toEqual(expect.stringMatching(/^\/api\/files\/.*\/x$/));
    expect(withUrlBasePath(template, '/base')).toBeUndefined();
    expect(templateSubstitutionEnd(template, template.indexOf('${', 3) + 1)).toBe(-1);
    // The normalizer keeps the substitution as written, which it takes for no path.
    expect(normalizeFetchURL(template)).toBeNull();
  });

  it.each([
    ['a division after a parenthesis', '(dir.length) / 2'],
    ['a division after a bracket', '[dir.length][0] / 2'],
  ] as const)('reads %s that no slash follows on its line', (_label, expression) => {
    // No regular expression can close on the line, so the slash divides.
    const template = `\`\${API}/files/\${${expression}}?x\``;
    expect(evaluate(template)).toBe('/api/files/0.5?x');
    expect(withUrlBasePath(template, '/base')).toBe(`\`/base/files/\${${expression}}?x\``);
  });

  it('reads a division after a non-null assertion that no slash follows on its line', () => {
    // `total!` is a value in TypeScript, so the slash divides; JavaScript would read `!/re/` as a
    // negation, so the scanner scans both readings and only the division closes the substitution.
    const template = '`${API}/files/${total! / 2 + "}"}?x`';
    expect(templateSubstitutionEnd(template, template.indexOf('${total') + 1)).toBe(
      template.lastIndexOf('}?x'),
    );
    expect(withUrlBasePath(template, '/base')).toBe('`/base/files/${total! / 2 + "}"}?x`');
  });

  it('declines a division after a non-null assertion that more text follows', () => {
    // tsc accepts the template and its output evaluates to `/api/files/4}/x`: `total!` is a
    // value there, while JavaScript would read `!/re/` as a negation of a regular expression.
    const template = '`${API}/files/${total! / 2 + "}"}/x`';
    expect(templateSubstitutionEnd(template, template.indexOf('${total') + 1)).toBe(-1);
    expect(withUrlBasePath(template, '/base')).toBeUndefined();
  });
});

// A word the text does not classify (`of`, `yield`, `let` are names in one program and operators in
// another) and a line break after an operand (automatic semicolon insertion) leave a slash
// undecided. Node evaluates each template to a path in which the slash divides.
describe('a slash after a word or a line break that the text alone cannot read', () => {
  const evaluate = (template: string): unknown =>
    new Function('API', 'dir', `return ${template};`)('/api', 'd');
  const CONTEXTUAL = ['of', 'yield', 'await', 'async', 'let', 'static', 'get', 'set', 'as', 'from'];
  const DIVISIONS = [
    ...CONTEXTUAL.map(
      (word) =>
        [
          `a division after a variable called ${word}`,
          `(() => { var ${word} = 4; return ${word} / 2 + "}" })()`,
        ] as const,
    ),
    [
      'a division on the line after an operand',
      '(() => { const total = 4; return total\n/ 2 + "}" })()',
    ],
    [
      'a division after a comment that holds a line break',
      '(() => { const total = 4; return total /* \n */ / 2 + "}" })()',
    ],
  ] as const;

  it.each(DIVISIONS)('reads %s that no slash follows on its line', (_label, expression) => {
    const template = `\`\${API}/files/\${${expression}}?x\``;
    expect(evaluate(template)).toBe('/api/files/2}?x');
    expect(withUrlBasePath(template, '/base')).toBe(`\`/base/files/\${${expression}}?x\``);
  });

  // The same slash starts a regular expression when the word is the operator, so the text alone
  // does not tell which of the two scans delimits the substitution.
  it.each([
    [
      'a regular expression after of',
      "(() => { for (const found of /}/.exec('}')) return found.length })()",
    ],
    ['a regular expression after yield', '(function* () { yield /}/g })().next().value.flags'],
    ['a regular expression after await', '(async () => { await /}/ })() instanceof Promise'],
  ] as const)('declines %s', (_label, expression) => {
    const template = `\`\${API}/files/\${${expression}}/x\``;
    expect(evaluate(template)).toMatch(/^\/api\/files\/.*\/x$/);
    expect(templateSubstitutionEnd(template, template.indexOf('${', 3) + 1)).toBe(-1);
    expect(withUrlBasePath(template, '/base')).toBeUndefined();
  });

  it.each(DIVISIONS)('declines %s that more text follows', (_label, expression) => {
    const template = `\`\${API}/files/\${${expression}}/x\``;
    expect(evaluate(template)).toBe('/api/files/2}/x');
    expect(templateSubstitutionEnd(template, template.indexOf('${', 3) + 1)).toBe(-1);
    expect(withUrlBasePath(template, '/base')).toBeUndefined();
    expect(normalizeFetchURL(template)).toBeNull();
  });
});

// Text the scanner declines is text the tool cannot delimit, so every consumer withholds it as a
// whole: none keeps the raw expression and reads a path out of its parts. Node evaluates each
// template to a path (the substitutions are valid expressions).
describe('a template the scanner declines', () => {
  const evaluate = (template: string): unknown =>
    new Function('items', 'index', 'divisor', 'left', 'right', 'n', `return ${template};`)(
      [4],
      0,
      2,
      'l',
      'r',
      4,
    );
  const DECLINED = [
    ['a division before a conditional', '`/api/${items[index] / divisor ? left : right}/next`'],
    ['a division after a postfix increment', '`/api/${n++ / 2}/next`'],
    ['a division after a bracket in a leading substitution', '`${items[index] / divisor}/next`'],
    ['a division after a postfix increment in a leading substitution', '`${n++ / 2}/next`'],
  ] as const;

  it.each(DECLINED)('is a path in Node and no path to any consumer: %s', (_label, template) => {
    expect(evaluate(template)).toEqual(expect.stringMatching(/\/next$/));
    expect(templateSubstitutionEnd(template, template.indexOf('${') + 1)).toBe(-1);
    expect(normalizeFetchURL(template)).toBeNull();
    expect(normalizeConsumerPath(template.slice(1, -1))).toBeNull();
    expect(replaceTemplateSubstitutions(template.slice(1, -1), '#')).toBeNull();
  });

  it.each(DECLINED.filter(([label]) => label.includes('leading')))(
    'names no base and keeps no request: %s',
    (_label, template) => {
      expect(stripLeadingTemplatePrefix(template.slice(1, -1))).toBeNull();
      expect(withUrlBasePath(template, '/base')).toBeUndefined();
      expect(urlBaseLabel(template)).toBeUndefined();
      const { context } = harness(JavaScript, javascriptProvider, 'client.js');
      expect(context(`request(${template});`).context.calls()).toEqual([]);
    },
  );
});

// A leading `${…}` is read as an origin only when its value can be a URL origin or base: a string
// the text does not show. Node evaluates each template below; the rows that are no origin print
// `NaN/api`, `[object Object]/api`, a number or a transformed text, and a request goes there.
for (const [name, grammar, provider, filePath] of grammars) {
  describe(`${name}: what a leading substitution may be an origin`, () => {
    const { baseOf } = harness(grammar, provider, filePath);
    const STUBS = {
      process: { env: { API: 'http://h' } },
      meta: { env: { VITE_API: 'http://h' } },
      config: { get: () => 'http://h' },
      getEnv: () => 'http://h',
      getBase: () => 'http://h',
      Deno: { env: { get: () => 'http://h' } },
      Bun: { env: { API: 'http://h' } },
      window: { location: { origin: 'http://h' }, parseInt, history: { length: 2 } },
      location: { origin: 'http://h', toString: () => 'http://h' },
      history: { length: 2 },
      screen: {},
      localStorage: {},
      sessionStorage: {},
      caches: {},
      indexedDB: {},
      frames: {},
      opener: {},
      top: { location: { origin: 'http://h' } },
      parent: { location: { origin: 'http://h' } },
      document: { baseURI: 'http://h', URL: 'http://h' },
      origin: 'http://h',
      base: 'http://h/x',
      port: 3000,
      x: 'h',
    };
    const evaluate = (expression: string): string =>
      new Function(
        ...Object.keys(STUBS),
        `return \`\${${expression.replaceAll('import.meta', 'meta')}}/api\`;`,
      )(...Object.values(STUBS)) as string;
    const baseOfOrigin = (expression: string) =>
      baseOf(`const API = \`\${${expression}}/api\`;\nrequest(\`\${API}/users\`);`);

    it.each([
      ['process.env.API', 'process.env.API'],
      ["process.env['API']", "process.env['API']"],
      ['import.meta.env.VITE_API', 'import.meta.env.VITE_API'],
      ['an environment read of Deno', "Deno.env.get('API')"],
      ['an environment read of Bun', 'Bun.env.API'],
      ['a getter with one string key', "config.get('api')"],
      ['a function of the environment with one string key', "getEnv('API_HOST')"],
      ['a call of an unknown callee that takes nothing', 'getBase()'],
      ['the origin of a URL', 'new URL(base).origin'],
      ['window.location.origin', 'window.location.origin'],
      ['location.origin', 'location.origin'],
      ['location, whose string is a URL', 'location'],
      ['origin, a string in browsers', 'origin'],
      ['document.baseURI', 'document.baseURI'],
      ['document.URL', 'document.URL'],
      ['top.location.origin', 'top.location.origin'],
      ['parent.location.origin', 'parent.location.origin'],
    ])('keeps %s as an origin', (_label, expression) => {
      expect(evaluate(expression)).toBe('http://h/api');
      expect(baseOfOrigin(expression)).toEqual(path('/api'));
    });

    it.each([
      ['a parseInt call', "parseInt('API_HOST')", 'NaN/api'],
      ['a parseFloat call', "parseFloat('API_HOST')", 'NaN/api'],
      ['a Number call', "Number('3000')", '3000/api'],
      ['a Boolean call', "Boolean('x')", 'true/api'],
      ['a BigInt call', "BigInt('3')", '3/api'],
      ['Math.random()', 'Math.random()', /^0\.\d+\/api$/],
      ['JSON.stringify(x)', 'JSON.stringify(x)', '"h"/api'],
      ['Object.keys(x)', 'Object.keys(x)', '0/api'],
      ['Date.now()', 'Date.now()', /^\d+\/api$/],
      ['new Date()', 'new Date(0).getTime()', '0/api'],
      ['String(port)', 'String(port)', '3000/api'],
      ['encodeURIComponent(x)', 'encodeURIComponent(x)', 'h/api'],
      ['the process.env object', 'process.env', '[object Object]/api'],
      ['the process object', 'process', '[object Object]/api'],
      ['console', 'console', /^\[object .*\]\/api$/],
      ['window', 'window', '[object Object]/api'],
      ['undefined', 'undefined', 'undefined/api'],
      ['NaN', 'NaN', 'NaN/api'],
      ['Infinity', 'Infinity', 'Infinity/api'],
      ['a standard member of window', 'window.parseInt', /^function parseInt/],
      ['window.history', 'window.history', /^\[object Object\]\/api$/],
      ['history', 'history', /^\[object Object\]\/api$/],
      ['history.length', 'history.length', '2/api'],
      ['screen', 'screen', /^\[object Object\]\/api$/],
      ['localStorage', 'localStorage', /^\[object Object\]\/api$/],
      ['sessionStorage', 'sessionStorage', /^\[object Object\]\/api$/],
      ['caches', 'caches', /^\[object Object\]\/api$/],
      ['indexedDB', 'indexedDB', /^\[object Object\]\/api$/],
      ['frames', 'frames', /^\[object Object\]\/api$/],
      ['opener', 'opener', /^\[object Object\]\/api$/],
      ['top', 'top', /^\[object Object\]\/api$/],
      ['parent', 'parent', /^\[object Object\]\/api$/],
      ['navigator', 'navigator', /^\[object \w+\]\/api$/],
      ['performance', 'performance', /^\[object \w+\]\/api$/],
      ['crypto', 'crypto', /^\[object \w+\]\/api$/],
    ])('declines %s: Node prints a value that is no origin', (_label, expression, printed) => {
      const evaluated = evaluate(expression);
      if (typeof printed === 'string') expect(evaluated).toBe(printed);
      else expect(evaluated).toMatch(printed);
      expect(baseOfOrigin(expression)).toBeUndefined();
    });

    it.each([
      ["String('/v1')", '/v1'],
      ["'/' + encodeURIComponent('a b')", '/a%20b'],
      ["decodeURIComponent('%2Fv1')", '/v1'],
      ["encodeURI('/a b')", '/a%20b'],
      ["'/' + decodeURI('%7Ev1')", '/~v1'],
      ["atob('L3Yx')", '/v1'],
    ])('folds %s on a literal argument', (call, value) => {
      expect(new Function(`return ${call};`)()).toBe(value);
      expect(baseOf(`const API = ${call} + '/api';\nrequest(\`\${API}/users\`);`)).toEqual(
        path(`${value}/api`),
      );
    });

    it('does not fold a text function the file binds or calls with a throw', () => {
      expect(() => decodeURIComponent('%')).toThrow();
      expect(
        baseOf(`const API = decodeURIComponent('%') + '/api';\nrequest(\`\${API}/users\`);`),
      ).toBeUndefined();
      expect(
        baseOf(
          `const String = (v) => '/other';\nconst API = String('/v1');\nrequest(\`\${API}/users\`);`,
        ),
      ).toBeUndefined();
    });

    it('reads the two reported shapes', () => {
      expect(
        baseOf("const BASE = parseInt('API_HOST');\nrequest(`${BASE}/users`);"),
      ).toBeUndefined();
      expect(baseOf('request(`${process.env}/users`);')).toBeUndefined();
    });
  });
}

// A dot segment is what a WHATWG URL parser removes: `.` and `..`, each dot written out or as
// `%2e`, in any case. A name that starts with dots is a segment like any other.
describe('a dot segment', () => {
  const resolvesAway = (segment: string): boolean =>
    new URL(`/s1/s1b/${segment}/s2`, 'http://h').pathname.split('/').length < 5;
  const SEGMENTS = [
    '.well-known',
    '.café',
    '.éa',
    '.日本',
    '..x',
    '..日本',
    '...',
    '.;x',
    '.:x',
    '..%2e',
    '.%2e%2e',
    '%2e%2e%2e',
    '.%2',
    '.',
    '..',
    '%2e',
    '%2E',
    '.%2E',
    '%2E.',
    '%2e%2E',
    '%2E%2e',
  ];

  it.each(SEGMENTS)('is read as %s by the URL parser and by hasDotSegment alike', (segment) => {
    expect(hasDotSegment(`/a/${segment}/b`)).toBe(resolvesAway(segment));
    expect(hasDotSegment(`/a/${segment}`)).toBe(resolvesAway(segment));
  });

  it.each([
    ['a backslash', '/a\\..\\b', '/a/../b'],
    ['a question mark', '/a/..?x=1', '/a/..'],
    ['a fragment', '/a/..#top', '/a/..'],
  ])('ends at %s as the URL parser does', (_label, path, bare) => {
    expect(new URL(path, 'http://h').pathname).toBe(new URL(bare, 'http://h').pathname);
    expect(hasDotSegment(path)).toBe(true);
  });

  // An interpolation is the INTERPOLATION marker, which may hold nothing or a dot.
  it.each([
    ['dots then an interpolation', `/a/.${INTERPOLATION}/b`, true],
    ['an interpolation then dots', `/a/${INTERPOLATION}./b`, true],
    ['percent-encoded dots around an interpolation', `/a/%2e${INTERPOLATION}%2e/b`, true],
    ['an interpolation alone', `/a/${INTERPOLATION}/b`, false],
    ['a name with an interpolation', `/a/x${INTERPOLATION}/b`, false],
    ['a hidden name with an interpolation', `/a/.well${INTERPOLATION}/b`, false],
  ])('treats %s as text that may be a dot segment: %s', (_label, path, expected) => {
    expect(hasDotSegment(path)).toBe(expected);
  });

  // A dollar sign the source wrote is text: `new URL` keeps each of these as a segment of its own,
  // and a template that interpolates in the same place may turn into a dot segment.
  it.each([
    ['/.$/x', '/.${x}/x', true],
    ['/$./x', '/${x}./x', true],
    ['/a/.$b/c', '/a/.${x}b/c', false],
    ['/price/$5', '/price/${x}5', false],
    ['/a$b', '/a${x}b', false],
  ])('reads %s as text and %s as a dot segment that may form: %s', (literal, interpolated, may) => {
    const template = (path: string) => `\`\${API}${path}\``;
    expect(new URL(literal, 'http://h').pathname.split('/')).toHaveLength(
      literal.split('/').length,
    );
    expect(hasDotSegment(literal)).toBe(false);
    expect(withUrlBasePath(template(literal), '/base')).toBe(
      template(`/base${literal}`).replace('${API}', ''),
    );
    expect(withUrlBasePath(template(interpolated), '/base') === undefined).toBe(may);
  });
});

// The edge reason writes a base as `<name>=<path>` and splits at the last `=`: that is exact only
// while no path holds one. A base path is made of `[\w.~@%-]` segments, so a value with `=` (a
// query-like or base64-like text) is no base path at all.
for (const [name, grammar, provider, filePath] of grammars) {
  describe(`${name}: a base value that holds an equals sign`, () => {
    const { baseOf, context } = harness(grammar, provider, filePath);
    it.each(['/api=v1', '/a/b=', '/api/dGVzdA==', '/a?b=c', '/a|b'])(
      'is no base path: %s',
      (value) => {
        expect(baseOf(`const API = '${value}';\nrequest(\`\${API}/users\`);`)).toBeUndefined();
        expect(context(`export const API = '${value}';`).context.urlConstants()).toEqual([]);
      },
    );
  });
}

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

describe('the module an imported base is read from', () => {
  const forward = (
    filePath: string,
    exportedName: string,
    specifier: string,
    loose = false,
  ): FetchWrapperReexport => ({
    filePath,
    exportedName,
    from: { specifier, importedName: exportedName },
    ...(loose ? { loose: true as const } : {}),
  });
  // What the module that declares the base records for it.
  const declaration: FetchWrapperReexport = { filePath: 'constants.js', exportedName: 'API' };
  /** `constants.js` declares the base `API` and the wrapper `request`; `client.js` imports both from `./barrel`. */
  const resolve = (reexports: FetchWrapperReexport[]) => {
    const wrapper: FetchWrapperDef = {
      filePath: 'constants.js',
      functionName: 'request',
      definitionId: 'request',
      bindingId: 'request',
      moduleScope: true,
      exportedNames: ['request'],
      seed: true,
      forwardsUrl: false,
      forwardsTo: [],
    };
    const call: FetchWrapperCall = {
      filePath: 'client.js',
      functionName: 'request',
      target: { kind: 'import', specifier: './barrel', importedName: 'request' },
      fetchURL: '/users',
      lineNumber: 1,
      callPosition: { row: 0, column: 0 },
    };
    const resolved = resolveFetchWrapperTargets(
      [wrapper],
      [call],
      (_fromFile, specifier) => [`${specifier.slice(2)}.js`],
      [...reexports, declaration],
      [{ filePath: 'constants.js', exportedNames: ['API'] }],
    );
    return {
      base: resolved.resolveImport('client.js', './barrel', 'API'),
      wrapper: resolved.calls[0].target,
    };
  };
  const declared = { filePath: 'constants.js', importedName: 'API' };
  const wrapperAt = { kind: 'resolved-import', filePath: 'constants.js', importedName: 'request' };

  it('follows a forward the barrel is shown to end with', () => {
    expect(resolve([forward('barrel.js', 'API', './constants')]).base).toEqual(declared);
  });

  it('stops at a loose forward, which a wrapper is still followed through', () => {
    const { base, wrapper } = resolve([
      forward('barrel.js', 'API', './constants', true),
      forward('barrel.js', 'request', './constants', true),
    ]);
    expect(base).toBeUndefined();
    expect(wrapper).toEqual(wrapperAt);
  });

  it('stops at a loose forward further down the chain', () => {
    const chain = (loose: boolean) =>
      resolve([
        forward('barrel.js', 'API', './middle'),
        forward('middle.js', 'API', './constants', loose),
      ]).base;
    expect(chain(false)).toEqual(declared);
    expect(chain(true)).toBeUndefined();
  });

  it('follows the forward that is shown beside a loose one', () => {
    // The module is shown to end with the first: the other was assigned before it.
    const shown = forward('barrel.js', 'API', './constants');
    const loose = forward('barrel.js', 'API', './other', true);
    expect(resolve([shown, loose]).base).toEqual(declared);
    expect(resolve([loose, shown]).base).toEqual(declared);
    // Whatever the loose one leads to.
    const other: FetchWrapperReexport = { filePath: 'other.js', exportedName: 'API' };
    expect(resolve([shown, loose, other]).base).toEqual(declared);
    // Two loose forwards leave the name unknown.
    expect(resolve([forward('barrel.js', 'API', './constants', true), loose]).base).toBeUndefined();
  });

  it('takes two export names of one base for one candidate', () => {
    // `constants.js` exports one base as `API` and as `API_BASE`; two barrels
    // forward one name each as `BASE`, and a third joins them with stars.
    const records: FetchWrapperReexport[] = [
      { filePath: 'constants.js', exportedName: 'API' },
      { filePath: 'constants.js', exportedName: 'API_BASE' },
      {
        filePath: 'a.js',
        exportedName: 'BASE',
        from: { specifier: './constants', importedName: 'API' },
      },
      {
        filePath: 'b.js',
        exportedName: 'BASE',
        from: { specifier: './constants', importedName: 'API_BASE' },
      },
      { filePath: 'barrel.js', exportedName: '*', from: { specifier: './a', importedName: '*' } },
      { filePath: 'barrel.js', exportedName: '*', from: { specifier: './b', importedName: '*' } },
    ];
    const through = (exportedNames: string[][]) =>
      resolveFetchWrapperTargets(
        [],
        [],
        (_fromFile, specifier) => [`${specifier.slice(2)}.js`],
        records,
        exportedNames.map((names) => ({ filePath: 'constants.js', exportedNames: names })),
      ).resolveImport('client.js', './barrel', 'BASE');
    expect(through([['API', 'API_BASE']])).toEqual({
      filePath: 'constants.js',
      importedName: 'API',
    });
    // Two bases of that module: the name is ambiguous.
    expect(through([['API'], ['API_BASE']])).toBeUndefined();
  });

  it('ends at a local export beside a loose forward', () => {
    const local = { filePath: 'barrel.js', exportedName: 'API' };
    const ended = { filePath: 'barrel.js', importedName: 'API' };
    const loose = forward('barrel.js', 'API', './constants', true);
    expect(resolve([loose, local]).base).toEqual(ended);
    expect(resolve([local, loose]).base).toEqual(ended);
  });

  it('reads no base from a name another star export gives a value that is no base', () => {
    const star = (specifier: string): FetchWrapperReexport => ({
      filePath: 'barrel.js',
      exportedName: '*',
      from: { specifier, importedName: '*' },
    });
    expect(resolve([star('./constants')]).base).toEqual(declared);
    // `other.js` exports an `API` of its own, a number or a function: every
    // export of a module is recorded, a base or not, so the name is ambiguous.
    const other: FetchWrapperReexport = { filePath: 'other.js', exportedName: 'API' };
    expect(resolve([star('./constants'), star('./other'), other]).base).toBeUndefined();
    expect(resolve([star('./other'), star('./constants'), other]).base).toBeUndefined();
  });

  it('keeps what the walk of a wrapper found from the walk of a constant', () => {
    // The wrapper is resolved first, through the same loose forward.
    const { base, wrapper } = resolve([
      forward('barrel.js', 'request', './constants', true),
      forward('barrel.js', 'API', './request-barrel'),
      forward('request-barrel.js', 'API', './constants', true),
    ]);
    expect(wrapper).toEqual(wrapperAt);
    expect(base).toBeUndefined();
    const shared = resolveFetchWrapperTargets(
      [],
      [
        {
          filePath: 'client.js',
          functionName: 'API',
          target: { kind: 'import', specifier: './barrel', importedName: 'API' },
          fetchURL: '/users',
          lineNumber: 1,
          callPosition: { row: 0, column: 0 },
        },
      ],
      (_fromFile, specifier) => [`${specifier.slice(2)}.js`],
      [forward('barrel.js', 'API', './constants', true), declaration],
      [{ filePath: 'constants.js', exportedNames: ['API'] }],
    );
    expect(shared.calls[0].target).toEqual({ ...wrapperAt, importedName: 'API' });
    expect(shared.resolveImport('client.js', './barrel', 'API')).toBeUndefined();
  });
});
