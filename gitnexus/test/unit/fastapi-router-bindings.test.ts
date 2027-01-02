/**
 * Unit tests for {@link extractFastAPIRouterBindings} — the per-file
 * syntax-tree extractor that the parse worker calls on every Python file.
 * The cross-file aggregation that turns these raw records into prefix
 * maps lives in parse-impl and is covered by
 * `fastapi-prefix-pipeline.test.ts` (integration) plus
 * `http-route-extractor.test.ts` (group layer). This file pins the
 * shape the worker emits, so a regression in reading the calls or
 * the imports fails here first.
 *
 * What this file is responsible for:
 *   • Shape A `app.include_router(<mod>.router, prefix=…)` and
 *     Shape B `app.include_router(<local>, prefix=…)` are both
 *     captured.
 *   • `<host>.include_router` matches any host name, not just `app`.
 *   • Module path keying is two-tiered: short basename (always) and
 *     long `<parent>/<stem>` key (whenever the import path was
 *     multi-segment).
 *   • Relative imports (`from .calls import …`,
 *     `from ..siblings.calls import …`) are captured.
 *   • `as`-aliased imports route the prefix to the alias, not to
 *     `router`.
 *   • Unprefixed includes from any host are captured as `prefix: ''`
 *     propagation edges; calls whose `prefix=` is not a string literal
 *     are not captured.
 */

import Parser from 'tree-sitter';
import Python from 'tree-sitter-python';
import { describe, it, expect } from 'vitest';
import {
  extractFastAPIRouterBindings,
  lastDottedSegment,
  lastTwoSegmentsAsPath,
  type ExtractedRouterConstructorPrefix,
  type ExtractedRouterInclude,
  type ExtractedRouterImport,
  type ExtractedRouterModuleAlias,
} from '../../src/core/ingestion/route-extractors/fastapi-router-bindings.js';
import { resolveFastAPIRouterPrefixes } from '../../src/core/ingestion/route-extractors/fastapi-router-prefixes.js';

const parser = new Parser();
parser.setLanguage(Python);

function run(filePath: string, content: string) {
  const includes: ExtractedRouterInclude[] = [];
  const imports: ExtractedRouterImport[] = [];
  const root = parser.parse(content).rootNode;
  extractFastAPIRouterBindings(filePath, content, root, includes, imports);
  return { includes, imports };
}

function runFull(filePath: string, content: string) {
  const includes: ExtractedRouterInclude[] = [];
  const imports: ExtractedRouterImport[] = [];
  const moduleAliases: ExtractedRouterModuleAlias[] = [];
  const constructorPrefixes: ExtractedRouterConstructorPrefix[] = [];
  extractFastAPIRouterBindings(
    filePath,
    content,
    parser.parse(content).rootNode,
    includes,
    imports,
    moduleAliases,
    constructorPrefixes,
  );
  return { includes, imports, moduleAliases, constructorPrefixes };
}

describe('lastDottedSegment', () => {
  it('returns the last segment of an absolute dotted path', () => {
    expect(lastDottedSegment('api.users')).toBe('users');
    expect(lastDottedSegment('api.v2.users')).toBe('users');
  });

  it('strips leading dots from a relative path', () => {
    expect(lastDottedSegment('.users')).toBe('users');
    expect(lastDottedSegment('..api.users')).toBe('users');
    expect(lastDottedSegment('...users')).toBe('users');
  });

  it('returns the input when there is no dot after stripping', () => {
    expect(lastDottedSegment('users')).toBe('users');
  });

  it('returns the empty string for pure-dot inputs', () => {
    expect(lastDottedSegment('.')).toBe('');
    expect(lastDottedSegment('..')).toBe('');
    expect(lastDottedSegment('...')).toBe('');
  });
});

describe('lastTwoSegmentsAsPath', () => {
  it('joins the last two segments with `/`', () => {
    expect(lastTwoSegmentsAsPath('api.users')).toBe('api/users');
    expect(lastTwoSegmentsAsPath('app.api.users')).toBe('api/users');
  });

  it('strips leading dots before joining', () => {
    expect(lastTwoSegmentsAsPath('..api.users')).toBe('api/users');
  });

  it('returns the empty string when the path has only one segment', () => {
    // Single-segment imports cannot be promoted to a long key.
    expect(lastTwoSegmentsAsPath('users')).toBe('');
    expect(lastTwoSegmentsAsPath('.users')).toBe('');
  });

  it('returns the empty string for pure-dot inputs', () => {
    expect(lastTwoSegmentsAsPath('.')).toBe('');
    expect(lastTwoSegmentsAsPath('..')).toBe('');
  });
});

describe('extractFastAPIRouterBindings — Shape A (`<mod>.router`)', () => {
  it('captures app.include_router(<mod>.router, prefix=…)', () => {
    const { includes } = run(
      'main.py',
      [
        'from fastapi import FastAPI',
        'from api import users',
        'app = FastAPI()',
        "app.include_router(users.router, prefix='/users', tags=['users'])",
        '',
      ].join('\n'),
    );
    expect(includes).toHaveLength(1);
    expect(includes[0]).toMatchObject({
      filePath: 'main.py',
      routerExpr: 'users.router',
      prefix: '/users',
    });
    // Line number is 1-indexed and points to the include_router call.
    expect(includes[0].lineNumber).toBe(4);
  });

  it('captures non-`app` host variables', () => {
    // FINDING 4: production code commonly uses `api`, `application`,
    // `asgi_app` etc. Pinning the regex to `app.` would silently drop
    // these, which used to leave the ingestion and group layers
    // disagreeing on whether a prefix was applied.
    const { includes } = run(
      'main.py',
      [
        'from fastapi import FastAPI',
        'from api import users',
        'api = FastAPI()',
        "api.include_router(users.router, prefix='/users')",
        '',
      ].join('\n'),
    );
    expect(includes).toHaveLength(1);
    expect(includes[0].routerExpr).toBe('users.router');
    expect(includes[0].prefix).toBe('/users');
  });

  it('captures multiple Shape-A includes in the same file', () => {
    const { includes } = run(
      'main.py',
      [
        'from api import users, calls',
        'app = FastAPI()',
        "app.include_router(users.router, prefix='/users')",
        "app.include_router(calls.router, prefix='/calls')",
        '',
      ].join('\n'),
    );
    expect(includes).toHaveLength(2);
    expect(includes.map((i) => i.routerExpr).sort()).toEqual(['calls.router', 'users.router']);
  });
});

describe('extractFastAPIRouterBindings — Shape B (bare local name)', () => {
  it('captures app.include_router(<local>, prefix=…) and the import', () => {
    const { includes, imports } = run(
      'main.py',
      [
        'from fastapi import FastAPI',
        'from api.users import router as users_router',
        'app = FastAPI()',
        "app.include_router(users_router, prefix='/users')",
        '',
      ].join('\n'),
    );
    expect(imports).toHaveLength(1);
    expect(imports[0]).toMatchObject({
      filePath: 'main.py',
      localName: 'users_router',
      moduleKey: 'users',
      moduleKeyLong: 'api/users',
    });
    expect(includes).toHaveLength(1);
    expect(includes[0]).toMatchObject({
      filePath: 'main.py',
      routerExpr: 'users_router',
      prefix: '/users',
    });
  });

  it('captures the unaliased shape `from <mod> import router`', () => {
    const { imports } = run('main.py', ['from api.users import router', ''].join('\n'));
    expect(imports).toHaveLength(1);
    expect(imports[0]).toMatchObject({
      localName: 'router',
      moduleKey: 'users',
      moduleKeyLong: 'api/users',
    });
  });

  it('does NOT re-capture Shape A as Shape B (`<mod>.router` is not bare)', () => {
    // Anti-regression: INCLUDE_ROUTER_NAME_RE is intentionally
    // permissive (`(identifier)`). Without the lookahead in
    // extractFastAPIRouterBindings it would re-capture the bare
    // module name `users` from `users.router` and add a phantom
    // include with `routerExpr: "users"`.
    const { includes } = run(
      'main.py',
      ["app.include_router(users.router, prefix='/users')", ''].join('\n'),
    );
    const shapes = includes.map((i) => i.routerExpr).sort();
    expect(shapes).toEqual(['users.router']);
  });
});

describe('nested FastAPI router prefix resolution', () => {
  it('follows relative package and child imports without basename bleed', () => {
    const root = runFull(
      'src/one/app.py',
      "from .api import router as api_router\napp.include_router(api_router, prefix='/api')",
    );
    const pkg = runFull(
      'src/one/api/__init__.py',
      'from .models import router as models_router\nrouter.include_router(models_router)',
    );
    const resolved = resolveFastAPIRouterPrefixes(
      [
        'src/one/app.py',
        'src/one/api/__init__.py',
        'src/one/api/models.py',
        'src/two/api/models.py',
      ],
      [...root.includes, ...pkg.includes],
      [...root.imports, ...pkg.imports],
      [...root.moduleAliases, ...pkg.moduleAliases],
    );

    expect(resolved.prefixesByFile.get('src/one/api/models.py')).toEqual(new Set(['/api']));
    expect(resolved.prefixesByFile.has('src/two/api/models.py')).toBe(false);
    expect(pkg.includes[0]).toMatchObject({
      host: 'router',
      routerExpr: 'models_router',
      prefix: '',
    });
  });

  it('declines an absolute import shared by multiple source roots', () => {
    const root = runFull(
      'main.py',
      "from api.models import router as models_router\napp.include_router(models_router, prefix='/api')",
    );
    const resolved = resolveFastAPIRouterPrefixes(
      ['main.py', 'one/api/models.py', 'two/api/models.py'],
      root.includes,
      root.imports,
      root.moduleAliases,
    );

    expect(resolved.prefixesByFile.size).toBe(0);
    expect(resolved.resolvedIncludes.size).toBe(0);
  });
});

describe('nested FastAPI router prefix resolution — edge cases', () => {
  function resolveSources(sources: Record<string, string>) {
    const parts = Object.entries(sources).map(([file, src]) => runFull(file, src));
    return resolveFastAPIRouterPrefixes(
      Object.keys(sources),
      parts.flatMap((p) => p.includes),
      parts.flatMap((p) => p.imports),
      parts.flatMap((p) => p.moduleAliases),
      parts.flatMap((p) => p.constructorPrefixes),
    );
  }

  it('mounts a router on the file that defines and includes it (#4875)', () => {
    const resolved = resolveSources({
      'main.py': "router = APIRouter()\napp.include_router(router, prefix='/v1')",
      'other.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile).toEqual(new Map([['main.py', new Set(['/v1'])]]));
    expect(resolved.resolvedIncludes.size).toBe(1);
  });

  it('keeps every prefix of a router its own file mounts twice', () => {
    const resolved = resolveSources({
      'main.py': [
        'router = APIRouter()',
        "app.include_router(router, prefix='/v1')",
        "app.include_router(router, prefix='/v2')",
      ].join('\n'),
    });
    expect(resolved.prefixesByFile.get('main.py')).toEqual(new Set(['/v1', '/v2']));
  });

  it.each([
    ['defined in the same file', 'router = APIRouter()', 'main.py'],
    ['imported from another file', 'from api.users import router', 'api/users.py'],
  ])('keeps the bare mount next to a prefixed one for a router %s', (_name, binding, file) => {
    const resolved = resolveSources({
      'main.py': [
        binding,
        'app.include_router(router)',
        "app.include_router(router, prefix='/v1')",
      ].join('\n'),
      'api/users.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile).toEqual(new Map([[file, new Set(['/v1', ''])]]));
  });

  it('passes both mounts of a router on to its child routers', () => {
    const resolved = resolveSources({
      'main.py': [
        'from api.users import router as users_router',
        'from api.items import router as items_router',
        'router = APIRouter()',
        'router.include_router(users_router)',
        "router.include_router(items_router, prefix='/items')",
        'app.include_router(router)',
        "app.include_router(router, prefix='/v1')",
      ].join('\n'),
      'api/users.py': 'router = APIRouter()',
      'api/items.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile.get('api/users.py')).toEqual(new Set(['/v1', '']));
    expect(resolved.prefixesByFile.get('api/items.py')).toEqual(new Set(['/v1/items', '/items']));
  });

  it('does not pair the mounts of two hosts in one file', () => {
    const resolved = resolveSources({
      'main.py': [
        'router = APIRouter()',
        "app.include_router(router, prefix='/v1')",
        'unused_router.include_router(router)',
      ].join('\n'),
    });
    expect(resolved.prefixesByFile).toEqual(new Map([['main.py', new Set(['/v1'])]]));
  });

  it('lets a prefixed mount win over a bare one in another file', () => {
    const resolved = resolveSources({
      'main.py': "from api.users import router\napp.include_router(router, prefix='/v1')",
      'tests/app.py': 'from api.users import router\napp.include_router(router)',
      'api/users.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile).toEqual(new Map([['api/users.py', new Set(['/v1'])]]));
  });

  it.each([
    ['a comment', "# app.include_router(router, prefix='/old')"],
    ['a trailing comment', "x = 1  # app.include_router(router, prefix='/old')"],
    ['a commented argument', "app.include_router(\n  router,\n  # prefix='/old',\n)"],
    ['a docstring', '"""Usage:\n\napp.include_router(router, prefix=\'/old\')\n"""'],
    ['a commented constructor', "# router = APIRouter(prefix='/old')"],
  ])('does not read a mount from %s', (_name, text) => {
    const parsed = runFull('main.py', `router = APIRouter()\napp.include_router(router)\n${text}`);
    expect(parsed.includes.map((inc) => inc.prefix).filter(Boolean)).toEqual([]);
    expect(parsed.constructorPrefixes).toEqual([]);
  });

  it.each(["''''''", '""""""', "'''\\\n'''"])(
    'keeps a mount whose prefix is written %s',
    (prefix) => {
      const { includes } = runFull('main.py', `app.include_router(router, prefix=${prefix})`);
      expect(includes).toMatchObject([{ host: 'app', routerExpr: 'router', prefix: '' }]);
    },
  );

  it.each([
    ['a one-line docstring', '"""Use app.include_router(router, prefix=\'/old\')."""'],
    ['a plain string', `text = "app.include_router(router, prefix='/old')"`],
    ['an example in a variable', "EXAMPLE = '''\napp.include_router(router, prefix=\"/old\")\n'''"],
  ])('does not read a mount from %s', (_name, text) => {
    expect(runFull('main.py', `router = APIRouter()\n${text}`).includes).toEqual([]);
  });

  it.each([
    'f"{settings["#tag"]}"',
    'f"{settings[" #tag"]}"',
    "F'{settings['a #tag']}'",
    'rf"{{#}} {settings[" #tag"]}"',
    'f"{{ #1"',
    `f"{ {'#tag': 1}["#tag"] }"`,
    'f"""{settings[" #tag"]}"""',
  ])('keeps a mount after the f-string %s', (tag) => {
    const { includes } = runFull(
      'main.py',
      `app.include_router(router, tags=[${tag}], prefix="/v1")`,
    );
    expect(includes).toMatchObject([{ routerExpr: 'router', prefix: '/v1' }]);
  });

  it.each(['x = 1;# """', 'x = 1  # """', "x = 1;# '''"])('keeps a mount after `%s`', (line) => {
    const { includes } = runFull('main.py', `${line}\napp.include_router(router, prefix='/v1')`);
    expect(includes).toMatchObject([{ routerExpr: 'router', prefix: '/v1' }]);
  });

  it('skips a comment after an f-string or without a space before it', () => {
    const text = [
      'name = f"{x["a"]}" # app.include_router(router, prefix="/old")',
      'app.include_router(router,# prefix="/old"',
      ')',
    ].join('\n');
    expect(runFull('main.py', text).includes).toMatchObject([{ prefix: '', lineNumber: 2 }]);
  });

  it('does not read a prefix from inside another argument', () => {
    const { includes } = runFull(
      'main.py',
      `app.include_router(router, tags=["""(prefix='/old')"""], prefix='/v1')`,
    );
    expect(includes).toMatchObject([{ routerExpr: 'router', prefix: '/v1' }]);
  });

  it('keeps a mount that has a call inside a triple-quoted argument', () => {
    const { includes } = runFull(
      'main.py',
      "app.include_router(router, tags=['''a (b)\nc'''], prefix='/v1')",
    );
    expect(includes).toMatchObject([{ routerExpr: 'router', prefix: '/v1' }]);
  });

  it('does not read an import from a docstring', () => {
    const text = '"""Usage:\n\nfrom api.users import router\n"""\nrouter = APIRouter()';
    expect(runFull('main.py', text).imports).toEqual([]);
  });

  it('keeps strings with a # and the line numbers of real mounts', () => {
    const { includes } = runFull(
      'main.py',
      "# note\ncolor = '#fff'; app.include_router(router, tags=['#1'], prefix='/v1')  # mounted",
    );
    expect(includes).toMatchObject([{ prefix: '/v1', lineNumber: 2 }]);
  });

  it('carries a same-file mount and its APIRouter(prefix=...) to the child routers', () => {
    const resolved = resolveSources({
      'main.py': [
        'from api.users import router as users_router',
        "router = APIRouter(prefix='/api')",
        "router.include_router(users_router, prefix='/users')",
        "app.include_router(router, prefix='/v1')",
      ].join('\n'),
      'api/users.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile.get('api/users.py')).toEqual(new Set(['/v1/api/users']));
    expect(resolved.prefixesByFile.get('main.py')).toEqual(new Set(['/v1']));
  });

  it.each([
    ['a wildcard import', 'from api.users import *'],
    ['an unknown origin', 'router = users.router'],
    ['an attribute of another object', 'state.router = APIRouter()'],
  ])('does not claim a `router` from %s for the including file', (_name, binding) => {
    const resolved = resolveSources({
      'main.py': `${binding}\napp.include_router(router, prefix='/v1')`,
      'api/users.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile.has('main.py')).toBe(false);
    expect(resolved.resolvedIncludes.size).toBe(0);
  });

  it.each([
    [
      'an import over several lines',
      'from api.users import (\n    router,  # users\n    schemas,\n)',
    ],
    ['an import after an example', 'x = "router = APIRouter()"\nfrom api.users import router'],
    ['an import that replaces a router', 'router = APIRouter()\nfrom api.users import router'],
  ])('gives the mount to the imported file with %s', (_name, binding) => {
    const resolved = resolveSources({
      'main.py': `${binding}\napp.include_router(router, prefix='/v1')`,
      'api/users.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile).toEqual(new Map([['api/users.py', new Set(['/v1'])]]));
  });

  it('gives the mount to a router created after an import of the same name', () => {
    const resolved = resolveSources({
      'main.py': [
        'from api.users import router',
        'router = APIRouter()',
        "app.include_router(router, prefix='/v1')",
      ].join('\n'),
      'api/users.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile).toEqual(new Map([['main.py', new Set(['/v1'])]]));
  });

  it.each([
    [
      'a function has its own router',
      ['def helper():', '    router = APIRouter()', '', "app.include_router(router, prefix='/v1')"],
      'api/users.py',
    ],
    [
      'the router is replaced before the mounting function runs',
      [
        'def create(app):',
        "    app.include_router(router, prefix='/v1')",
        '',
        'router = APIRouter()',
        'create(app)',
      ],
      'main.py',
    ],
    [
      'the mounting function creates its own router',
      [
        'def create(app):',
        '    router = APIRouter()',
        "    app.include_router(router, prefix='/v1')",
      ],
      'main.py',
    ],
  ])('picks the right router after an import when %s', (_name, lines, file) => {
    const resolved = resolveSources({
      'main.py': ['from api.users import router', ...lines].join('\n'),
      'api/users.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile).toEqual(new Map([[file, new Set(['/v1'])]]));
  });

  it.each(['router', 'router: APIRouter', 'router=None'])(
    'does not claim a router passed in as the parameter `%s`',
    (parameter) => {
      const resolved = resolveSources({
        'main.py': `router = APIRouter()\ndef mount(app, ${parameter}):\n    app.include_router(router, prefix='/v1')`,
      });
      expect(resolved.prefixesByFile.size).toBe(0);
    },
  );

  it.each(["APIRouter(prefix='')", 'APIRouter()'])(
    'uses the module router `%s` over a prefixed one in a function',
    (constructor) => {
      const { constructorPrefixes } = runFull(
        'main.py',
        `router = ${constructor}\ndef helper():\n    router = APIRouter(prefix='/old')\n`,
      );
      expect(constructorPrefixes).toEqual([]);
    },
  );

  it('finds the router of the function around the one that mounts it', () => {
    const resolved = resolveSources({
      'main.py': [
        'from api.users import router',
        'def create(app):',
        '    router = APIRouter()',
        '    def mount():',
        "        app.include_router(router, prefix='/v1')",
        '    mount()',
      ].join('\n'),
      'api/users.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile).toEqual(new Map([['main.py', new Set(['/v1'])]]));
  });

  it.each([
    'app.include_router(router=router, prefix="/v1")',
    'app.include_router(prefix="/v1", tags=["x"], router=router)',
    'app.include_router(router=users.router, prefix="/v1")',
  ])('reads a router passed by keyword: %s', (call) => {
    const resolved = resolveSources({
      'main.py': `from api import users\nfrom api.users import router\n${call}`,
      'api/users.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile).toEqual(new Map([['api/users.py', new Set(['/v1'])]]));
  });

  it.each([
    [
      'global',
      ['def create():', '    global router', '    router = APIRouter()', 'create()'],
      "app.include_router(router, prefix='/v1')",
    ],
    [
      'nonlocal',
      [
        'def build(app):',
        '    router = None',
        '    def create():',
        '        nonlocal router',
        '        router = APIRouter()',
        '    create()',
        '    def mount():',
      ],
      "        app.include_router(router, prefix='/v1')",
    ],
  ])('follows a router created through a %s name', (_name, lines, call) => {
    const resolved = resolveSources({
      'main.py': ['from api.users import router', ...lines, call].join('\n'),
      'api/users.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile).toEqual(new Map([['main.py', new Set(['/v1'])]]));
  });

  it.each(['router', '_, router'])('does not claim the routers of a loop over `%s`', (target) => {
    const resolved = resolveSources({
      'main.py': [
        'from api.users import router as users_router',
        'router = APIRouter()',
        `for ${target} in ROUTERS:`,
        "    app.include_router(router, prefix='/v1')",
      ].join('\n'),
      'api/users.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile.size).toBe(0);
  });

  it.each([
    'router, other = load_routers()',
    '(other, [router, *rest]) = load_routers()',
    'other, *router = load_routers()',
    'with load_router() as router: pass',
    'if (router := load_router()): pass',
    'import router',
    'import shared.routers as router',
    'def router(): pass',
    'class router: pass',
  ])('does not claim a router replaced by `%s`', (line) => {
    const source = [
      'from fastapi import APIRouter, FastAPI',
      'app = FastAPI()',
      'router = APIRouter()',
      line,
      'app.include_router(router, prefix="/v1")',
    ];
    expect(run('/repo/main.py', source.join('\n')).includes[0].definedInFile).toBeUndefined();
  });

  it('keeps a router that an assignment only reads', () => {
    const source = [
      'from fastapi import APIRouter, FastAPI',
      'app = FastAPI()',
      'router = APIRouter()',
      'by_router[router], other = load_routers()',
      'app.include_router(router, prefix="/v1")',
    ];
    expect(run('/repo/main.py', source.join('\n')).includes[0].definedInFile).toBe(true);
  });

  it('gives a nonlocal router to the function that has the name', () => {
    const resolved = resolveSources({
      'main.py': [
        'from api.users import router',
        'def outer(app):',
        '    router = None',
        '    def middle():',
        '        def build():',
        '            nonlocal router',
        '            router = APIRouter()',
        '        build()',
        '    def mount():',
        "        app.include_router(router, prefix='/v1')",
      ].join('\n'),
      'api/users.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile).toEqual(new Map([['main.py', new Set(['/v1'])]]));
  });

  it.each([
    [
      'the app mounts it bare and another router includes it',
      ['app.include_router(b.router)', "app.include_router(a.router, prefix='/v1')"],
      ['router.include_router(b.router)'],
      [
        ['api/a.py', ['/v1']],
        ['api/b.py', ['', '/v1']],
      ],
    ],
    [
      'a router includes it both ways',
      ['app.include_router(a.router)'],
      ['router.include_router(b.router)', "router.include_router(b.router, prefix='/x')"],
      [['api/b.py', ['', '/x']]],
    ],
  ])('keeps the bare path of a router when %s', (_name, mounts, includes, expected) => {
    const resolved = resolveSources({
      'main.py': ['from api import a', 'from api import b', 'app = FastAPI()', ...mounts].join(
        '\n',
      ),
      'api/a.py': ['from api import b', 'router = APIRouter()', ...includes].join('\n'),
      'api/b.py': 'router = APIRouter()',
    });
    const actual = [...resolved.prefixesByFile].map(([file, set]) => [file, [...set].sort()]);
    expect(actual.sort()).toEqual(expected);
  });

  it('does not give a method the router of the class around it', () => {
    const resolved = resolveSources({
      'main.py': [
        'from api.users import router',
        'class Api:',
        '    router = APIRouter()',
        '    def mount(self, app):',
        "        app.include_router(router, prefix='/v1')",
      ].join('\n'),
      'api/users.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile).toEqual(new Map([['api/users.py', new Set(['/v1'])]]));
  });

  it('does not take a parameter named like the app for the app', () => {
    const resolved = resolveSources({
      'main.py': [
        'app = FastAPI()',
        'router = APIRouter()',
        "app.include_router(router, prefix='/v1')",
        'def mount(app):',
        '    app.include_router(router)',
      ].join('\n'),
    });
    expect(resolved.prefixesByFile).toEqual(new Map([['main.py', new Set(['/v1'])]]));
  });

  it('knows an app kept on an object in every method', () => {
    const { includes } = runFull(
      'main.py',
      [
        'class Server:',
        '    def __init__(self):',
        '        self.app = FastAPI()',
        '    def mount(self):',
        "        self.app.include_router(router, prefix='/v1')",
      ].join('\n'),
    );
    expect(includes).toMatchObject([{ host: 'self.app', hostIsApp: true }]);
  });

  it.each([
    ['only the one in the function', '', ['/api']],
    ['both', "\n@router.get('/b')\ndef b(): ...\n", []],
  ])('uses the prefix of the router that has the routes: %s', (_name, moduleRoute, expected) => {
    const { constructorPrefixes } = runFull(
      'main.py',
      [
        `router = APIRouter()${moduleRoute}`,
        'def create(app):',
        "    router = APIRouter(prefix='/api')",
        "    @router.get('/a')",
        '    def a(): ...',
        "    app.include_router(router, prefix='/v1')",
      ].join('\n'),
    );
    expect(constructorPrefixes.map((entry) => entry.prefix)).toEqual(expected);
  });

  it.each([
    ['f"/api"', ['/api']],
    ["rf'/api'", ['/api']],
    ['f"/team\'s"', ["/team's"]],
    ['f"""/api"""', ['/api']],
    ['f"/api" "/v1"', ['/api/v1']],
    ['"/api" f"/v1"', ['/api/v1']],
    ['f"/api" f"/{name}"', []],
    ['f"/{name}"', []],
  ])('reads the constructor prefix %s only when it is fixed', (prefix, expected) => {
    const { constructorPrefixes } = runFull('main.py', `router = APIRouter(prefix=${prefix})`);
    expect(constructorPrefixes.map((entry) => entry.prefix)).toEqual(expected);
  });

  it('finds a router created below the function that mounts it', () => {
    const resolved = resolveSources({
      'main.py':
        "def create(app):\n    app.include_router(router, prefix='/v1')\n\nrouter = APIRouter()",
    });
    expect(resolved.prefixesByFile).toEqual(new Map([['main.py', new Set(['/v1'])]]));
  });

  it('keeps the bare mount of one live app next to the prefixed mount of another', () => {
    const resolved = resolveSources({
      'main.py': [
        'app = FastAPI()',
        'admin = fastapi.FastAPI()',
        'router = APIRouter()',
        'app.include_router(router)',
        "admin.include_router(router, prefix='/v1')",
      ].join('\n'),
    });
    expect(resolved.prefixesByFile).toEqual(new Map([['main.py', new Set(['/v1', ''])]]));
  });

  it.each([
    "router: APIRouter = APIRouter(prefix='/api')",
    "router = fastapi.APIRouter(prefix='/api')",
  ])('passes the prefix of `%s` to child routers', (binding) => {
    const resolved = resolveSources({
      'main.py': [
        'from api.users import router as users_router',
        binding,
        'router.include_router(users_router)',
        "app.include_router(router, prefix='/v1')",
      ].join('\n'),
      'api/users.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile.get('api/users.py')).toEqual(new Set(['/v1/api']));
  });

  it.each(['router: APIRouter = APIRouter()', 'router = fastapi.APIRouter()'])(
    'mounts the router the file creates with `%s`',
    (binding) => {
      const resolved = resolveSources({
        'main.py': `${binding}\napp.include_router(router, prefix='/v1')`,
      });
      expect(resolved.prefixesByFile).toEqual(new Map([['main.py', new Set(['/v1'])]]));
    },
  );

  it('leaves an imported router to the file it comes from', () => {
    const resolved = resolveSources({
      'main.py': "from api.users import router\napp.include_router(router, prefix='/v1')",
      'api/users.py': 'router = APIRouter()',
    });
    expect(resolved.prefixesByFile).toEqual(new Map([['api/users.py', new Set(['/v1'])]]));
  });

  it('ignores a same-file router under another name, whose routes take no prefix', () => {
    const resolved = resolveSources({
      'main.py': "items = APIRouter()\napp.include_router(items, prefix='/v1')",
    });
    expect(resolved.prefixesByFile.size).toBe(0);
  });

  it('joins the parent APIRouter(prefix=...) between the mount and the child', () => {
    const resolved = resolveSources({
      'main.py':
        "from api import router as api_router\napp.include_router(api_router, prefix='/api')",
      'api/__init__.py': [
        'from .agents import router as agents_router',
        "router = APIRouter(prefix='/v1')",
        'router.include_router(agents_router)',
      ].join('\n'),
      'api/agents.py': 'router = APIRouter()',
    });

    expect(resolved.prefixesByFile.get('api/agents.py')).toEqual(new Set(['/api/v1']));
  });

  it('carries the parent APIRouter(prefix=...) when the parent is mounted bare', () => {
    const resolved = resolveSources({
      'main.py': 'from api import router as api_router\napp.include_router(api_router)',
      'api/__init__.py': [
        'from .agents import router as agents_router',
        'from .models import router as models_router',
        "router = APIRouter(prefix='/v1')",
        'router.include_router(agents_router)',
        'router.include_router(models_router)',
      ].join('\n'),
      'api/agents.py': 'router = APIRouter()',
      'api/models.py': 'router = APIRouter()',
    });

    expect(resolved.prefixesByFile.get('api/agents.py')).toEqual(new Set(['/v1']));
    expect(resolved.prefixesByFile.has('api/__init__.py')).toBe(false);
  });

  it('records nothing for an all-empty bare chain', () => {
    const resolved = resolveSources({
      'main.py': 'from api import router as api_router\napp.include_router(api_router)',
      'api/__init__.py':
        'from .agents import router as agents_router\nrouter.include_router(agents_router)',
      'api/agents.py': 'router = APIRouter()',
    });

    expect(resolved.prefixesByFile.size).toBe(0);
    expect(resolved.resolvedIncludes.size).toBe(0);
  });

  it('expands a deep diamond-shaped include graph once per (file, prefix)', () => {
    // 40 layers of two routers that each include both routers of the next
    // layer: 2^39 root-to-leaf paths, 80 distinct files.
    const layers = 40;
    const sources: Record<string, string> = {
      'main.py': "from pkg.l0_0 import router as root\napp.include_router(root, prefix='/api')",
    };
    for (let i = 0; i < layers; i++) {
      for (const j of [0, 1]) {
        sources[`pkg/l${i}_${j}.py`] =
          i === layers - 1
            ? 'router = APIRouter()'
            : [
                `from .l${i + 1}_0 import router as a`,
                `from .l${i + 1}_1 import router as b`,
                'router.include_router(a)',
                'router.include_router(b)',
              ].join('\n');
      }
    }

    const resolved = resolveSources(sources);

    expect(resolved.prefixesByFile.get(`pkg/l${layers - 1}_1.py`)).toEqual(new Set(['/api']));
  });

  it('passes a prefix through only a host literally named `router`', () => {
    const resolved = resolveSources({
      'main.py': "from api import api_router\napp.include_router(api_router.router, prefix='/api')",
      'api/api_router.py': [
        'from .items import router as items_router',
        'api_router = APIRouter()',
        'api_router.include_router(items_router)',
      ].join('\n'),
      'api/items.py': 'router = APIRouter()',
    });

    expect(resolved.prefixesByFile.get('api/api_router.py')).toEqual(new Set(['/api']));
    expect(resolved.prefixesByFile.has('api/items.py')).toBe(false);
  });
});

describe('extractFastAPIRouterBindings — relative imports', () => {
  it('captures single-dot relative imports (`from .calls import router as …`)', () => {
    // FINDING 2: the previous regex `[A-Za-z_][\w.]*` rejected
    // module paths starting with `.`, silently dropping every
    // relative-import Shape-B include. The PR description's own
    // motivating example used this shape — now pinned.
    const { imports } = run(
      'main.py',
      ['from .calls import router as calls_router', ''].join('\n'),
    );
    expect(imports).toHaveLength(1);
    expect(imports[0]).toMatchObject({
      localName: 'calls_router',
      moduleKey: 'calls',
    });
    // Single-segment relative paths cannot be promoted to a long key.
    expect(imports[0].moduleKeyLong).toBeUndefined();
  });

  it('captures multi-segment relative imports and emits a long key', () => {
    const { imports } = run(
      'main.py',
      ['from ..api.users import router as users_router', ''].join('\n'),
    );
    expect(imports).toHaveLength(1);
    expect(imports[0]).toMatchObject({
      localName: 'users_router',
      moduleKey: 'users',
      moduleKeyLong: 'api/users',
    });
  });
});

describe('extractFastAPIRouterBindings — long-key precision', () => {
  it('emits long key `api/users` for a multi-segment absolute import', () => {
    // FINDING 3: short-key-only collides for `api/users.py` vs
    // `admin/users.py`. The long key gives parse-impl the precision
    // it needs to bind a Shape-B include to the right file.
    const { imports } = run('main.py', ['from api.users import router', ''].join('\n'));
    expect(imports[0].moduleKeyLong).toBe('api/users');
  });

  it('omits the long key for a single-segment top-level import', () => {
    const { imports } = run('main.py', ['from users import router', ''].join('\n'));
    expect(imports[0].moduleKey).toBe('users');
    expect(imports[0].moduleKeyLong).toBeUndefined();
  });
});

describe('extractFastAPIRouterBindings — negative cases', () => {
  it('emits nothing for files without any include_router or import', () => {
    const { includes, imports } = run('helpers.py', 'def add(a, b):\n    return a + b\n');
    expect(includes).toEqual([]);
    expect(imports).toEqual([]);
  });

  it('captures unprefixed include_router calls with other keywords as propagation edges', () => {
    const { includes } = run(
      'main.py',
      [
        'app.include_router(users.router, tags=["users"])',
        'router.include_router(',
        '    items_router,',
        ')',
        '',
      ].join('\n'),
    );
    expect(includes.map(({ host, routerExpr, prefix }) => ({ host, routerExpr, prefix }))).toEqual([
      { host: 'app', routerExpr: 'users.router', prefix: '' },
      { host: 'router', routerExpr: 'items_router', prefix: '' },
    ]);
  });

  it('captures prefix= after nested-call arguments without an extra unprefixed edge', () => {
    const { includes } = run(
      'main.py',
      [
        'app.include_router(users.router, tags=["users"], prefix="/users")',
        'app.include_router(items.router, dependencies=[Depends(auth)], prefix="/items")',
        'app.include_router(orders_router, dependencies=[Depends(auth)], prefix="/orders")',
        'router.include_router(audit_router, dependencies=[Depends(auth)])',
        '',
      ].join('\n'),
    );
    expect(includes.map(({ routerExpr, prefix }) => ({ routerExpr, prefix }))).toEqual([
      { routerExpr: 'users.router', prefix: '/users' },
      { routerExpr: 'items.router', prefix: '/items' },
      { routerExpr: 'orders_router', prefix: '/orders' },
      { routerExpr: 'audit_router', prefix: '' },
    ]);
  });

  it('does not capture include_router calls with a non-string prefix', () => {
    // Only fixed strings can be read. Variables, f-strings with placeholders
    // and `+` expressions are not known at parse time.
    const { includes } = run(
      'main.py',
      ['app.include_router(users.router, prefix=PREFIX_USERS)', ''].join('\n'),
    );
    expect(includes).toEqual([]);
  });

  it('ignores non-router names in `from … import` lists', () => {
    const { imports } = run('main.py', ['from api.users import schemas, helpers', ''].join('\n'));
    expect(imports).toEqual([]);
  });

  it('correctly handles a mixed import list (router + others)', () => {
    const { imports } = run(
      'main.py',
      ['from api.users import router, schemas, helpers', ''].join('\n'),
    );
    expect(imports).toHaveLength(1);
    expect(imports[0].localName).toBe('router');
    expect(imports[0].moduleKey).toBe('users');
  });
});

describe('extractFastAPIRouterBindings — APIRouter constructor prefix', () => {
  it('captures same-file APIRouter(prefix=...) declarations', () => {
    const { constructorPrefixes } = runFull(
      'api/items.py',
      [
        'from fastapi import APIRouter',
        'router = APIRouter(prefix="/api/items", tags=["items"])',
        '',
        '@router.get("")',
        'def list_items():',
        '    return []',
        '',
      ].join('\n'),
    );

    expect(constructorPrefixes).toEqual([{ filePath: 'api/items.py', prefix: '/api/items' }]);
  });

  it('captures prefix after nested APIRouter arguments', () => {
    const { constructorPrefixes } = runFull(
      'api/items.py',
      [
        'from fastapi import APIRouter, Depends',
        'router = APIRouter(dependencies=[Depends(get_db)], prefix="/api/items")',
        '',
        '@router.get("")',
        'def list_items():',
        '    return []',
        '',
      ].join('\n'),
    );

    expect(constructorPrefixes).toEqual([{ filePath: 'api/items.py', prefix: '/api/items' }]);
  });

  it('does not emit constructor prefixes for non-router receivers yet', () => {
    const { constructorPrefixes } = runFull(
      'api/items.py',
      [
        'from fastapi import APIRouter',
        'api_router = APIRouter(prefix="/api")',
        '',
        '@api_router.get("/items")',
        'def list_items():',
        '    return []',
        '',
      ].join('\n'),
    );

    expect(constructorPrefixes).toEqual([]);
  });
});
