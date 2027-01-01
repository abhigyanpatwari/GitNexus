/**
 * Group HTTP-contract layer: FastAPI provider detections for non-literal decorator
 * paths (#2391 U5). Exercises `PYTHON_HTTP_PLUGIN.prepareRepo` + `scan` directly
 * with a real tree-sitter parser (no DB / extractor machinery), asserting:
 *   • an imported/composed constant resolves to the same path the ingestion side
 *     produces (R4 parity), including APIRouter(prefix=…) stacking;
 *   • string-literal routes are unchanged;
 *   • an unresolvable argument emits NO provider (skip parity with ingestion);
 *   • the cost gate: a literal-only repo builds no constant map (no extra parse).
 */

import { describe, it, expect } from 'vitest';
import Parser from 'tree-sitter';
import Python from 'tree-sitter-python';
import { PYTHON_HTTP_PLUGIN } from '../../../src/core/group/extractors/http-patterns/python.js';
import type { HttpDetection } from '../../../src/core/group/extractors/http-patterns/types.js';

const parser = new Parser();
const parseSource = (p: Parser, src: string): Parser.Tree => {
  p.setLanguage(Python);
  return p.parse(src);
};

interface RunResult {
  providers: { method: string; path: string }[];
  parseCalls: number;
}

async function run(files: Record<string, string>): Promise<RunResult> {
  let parseCalls = 0;
  const countingParse = (p: Parser, src: string): Parser.Tree => {
    parseCalls++;
    return parseSource(p, src);
  };
  const readFile = (rel: string): string | null => files[rel] ?? null;
  const ctx = await PYTHON_HTTP_PLUGIN.prepareRepo?.({
    repoPath: '/repo',
    files: Object.keys(files),
    parser,
    readFile,
    parseSource: countingParse,
  });
  const providers: { method: string; path: string }[] = [];
  for (const rel of Object.keys(files)) {
    if (!rel.endsWith('.py')) continue;
    const detections: HttpDetection[] = PYTHON_HTTP_PLUGIN.scan(
      parseSource(parser, files[rel]),
      ctx,
      rel,
    );
    for (const d of detections) {
      if (d.role === 'provider') providers.push({ method: d.method, path: d.path });
    }
  }
  return { providers, parseCalls };
}

const CONSTANTS = [
  'API_V1 = "/api/v1"',
  'API_V1_WIDGETS = API_V1 + "/widgets"',
  'API_V1_WIDGETS_GET = API_V1_WIDGETS + "/get"',
].join('\n');

describe('group FastAPI composed-constant providers (#2391)', () => {
  it('preserves backslashes in unrecognized escapes for app and router paths', async () => {
    const { providers } = await run({
      'routes.py': String.raw`BASE = "/api\_"
@app.get('/api\_status')
def status(): pass
@router.post("/api\_pay")
def pay(): pass
@app.put(BASE + "update")
def update(): pass
`,
    });
    expect(providers).toHaveLength(3);
    expect(providers).toContainEqual({ method: 'GET', path: String.raw`/api\_status` });
    expect(providers).toContainEqual({ method: 'POST', path: String.raw`/api\_pay` });
    expect(providers).toContainEqual({ method: 'PUT', path: String.raw`/api\_update` });
  });

  it('shares ingestion rules for grouped, adjacent, escaped and static formatted paths', async () => {
    const { providers } = await run({
      'routes.py': String.raw`BASE = ("/api")
ADJACENT = "/v" "1"
ESCAPED = "/\x70ay"
STATIC = f"/archive/{{id}}"
DYNAMIC = f"/{user}"
@app.get(BASE)
def base(): pass
@router.get(ADJACENT)
def adjacent(): pass
@app.post(ESCAPED)
def pay(): pass
@app.get(STATIC)
def archive(): pass
@app.put(BASE + ("/" "items"))
def update(): pass
@app.get(DYNAMIC)
def unknown(): pass
@router.get(BASE + f"/{user}")
def profile(): pass
@router.get(f"/{user}")
def interpolated(): pass
`,
    });
    expect(providers).toHaveLength(5);
    expect(providers).toContainEqual({ method: 'GET', path: '/api' });
    expect(providers).toContainEqual({ method: 'GET', path: '/v1' });
    expect(providers).toContainEqual({ method: 'POST', path: '/pay' });
    expect(providers).toContainEqual({ method: 'GET', path: '/archive/{id}' });
    expect(providers).toContainEqual({ method: 'PUT', path: '/api/items' });
  });

  it('keeps unresolved router aliases in their precise or basename fallback maps', async () => {
    const files: Record<string, string> = {
      'main.py': `from external import users as routes
from pkg.team import router as nested
from edge import router as local
from present import router as installed
import single
from fastapi import FastAPI

app = FastAPI()
app.include_router(routes.router, prefix='/users')
app.include_router(nested.router, prefix='/nested')
app.include_router(nested, prefix='/team')
app.include_router(local, prefix='/edge')
app.include_router(single.router, prefix='/single')
app.include_router(installed, prefix='/installed')
`,
      'present.py': 'from fastapi import APIRouter\nrouter = APIRouter()',
    };
    const context = await PYTHON_HTTP_PLUGIN.prepareRepo?.({
      repoPath: '/repo',
      files: Object.keys(files),
      parser,
      readFile: (rel) => files[rel],
      parseSource,
    });
    expect(context).toMatchObject({
      prefixesByFile: new Map([['present.py', new Set(['/installed'])]]),
      prefixesByLongKey: new Map([
        ['external/users', new Set(['/users'])],
        ['pkg/team', new Set(['/nested', '/team'])],
      ]),
      prefixesByShortKey: new Map([
        ['edge', new Set(['/edge'])],
        ['single', new Set(['/single'])],
      ]),
    });
  });

  it('stops before parsing the next file when tree release rejects', async () => {
    const parsed: string[] = [];
    const files = ['first.py', 'second.py', 'third.py'];
    const failure = new Error('release failed');
    const prepare = PYTHON_HTTP_PLUGIN.prepareRepo?.({
      repoPath: '/repo',
      files,
      parser,
      readFile: (rel) => `# include_router in ${rel}`,
      parseSource: (p, source) => {
        parsed.push(source);
        return parseSource(p, source);
      },
      releaseTrees: () => (parsed.length ? Promise.reject(failure) : Promise.resolve()),
    });
    await expect(prepare).rejects.toBe(failure);
    expect(parsed).toEqual(['# include_router in first.py']);
  });

  it('resolves an imported composed constant to its full path', async () => {
    const { providers } = await run({
      'app/constants.py': CONSTANTS,
      'app/routes.py': [
        'from fastapi import APIRouter',
        'from .constants import API_V1_WIDGETS_GET',
        'router = APIRouter()',
        '@router.post(API_V1_WIDGETS_GET)',
        'async def create(): return {}',
      ].join('\n'),
    });
    expect(providers).toContainEqual({ method: 'POST', path: '/api/v1/widgets/get' });
  });

  it('stacks an APIRouter(prefix=…) onto a resolved composed path', async () => {
    const { providers } = await run({
      'app/constants.py': CONSTANTS,
      'app/routes.py': [
        'from fastapi import APIRouter',
        'from .constants import API_V1_WIDGETS_GET',
        'router = APIRouter(prefix="/v2")',
        '@router.post(API_V1_WIDGETS_GET)',
        'async def create(): return {}',
      ].join('\n'),
    });
    expect(providers).toContainEqual({ method: 'POST', path: '/v2/api/v1/widgets/get' });
  });

  it('leaves a string-literal route unchanged and emits no provider for an unresolvable arg', async () => {
    const { providers } = await run({
      'app/routes.py': [
        'from fastapi import APIRouter',
        'router = APIRouter()',
        '@router.get("/literal/health")',
        'async def health(): return {}',
        '@router.delete(UNKNOWN_CONST)',
        'async def remove(): return {}',
      ].join('\n'),
    });
    expect(providers).toContainEqual({ method: 'GET', path: '/literal/health' });
    expect(providers.some((p) => p.method === 'DELETE')).toBe(false);
  });

  it('cost gate: a literal-only repo parses no files for constants', async () => {
    // No non-literal decorator and no include_router ⇒ prepareRepo does zero
    // parsing (the constant map is never built).
    const { parseCalls } = await run({
      'app/routes.py': [
        'from fastapi import APIRouter',
        'router = APIRouter()',
        '@router.get("/only/literal")',
        'async def f(): return {}',
      ].join('\n'),
    });
    expect(parseCalls).toBe(0);
  });

  it('cost gate: a composed repo does parse for constants', async () => {
    const { parseCalls } = await run({
      'app/constants.py': CONSTANTS,
      'app/routes.py': '@router.post(API_V1_WIDGETS_GET)\nasync def f(): return {}\n',
    });
    expect(parseCalls).toBeGreaterThan(0);
  });

  it('resolves a string-literal-LEADING concat as the sole composed route (#2393 parity)', async () => {
    // `@router.get("/api" + SUFFIX)` starts with a quote, so the pre-widen cost
    // gate missed it and the group dropped a route ingestion resolved.
    const { providers, parseCalls } = await run({
      'app/constants.py': 'SUFFIX = "/users"',
      'app/routes.py': [
        'from fastapi import APIRouter',
        'from .constants import SUFFIX',
        'router = APIRouter()',
        '@router.get("/api" + SUFFIX)',
        'async def list_users(): return {}',
      ].join('\n'),
    });
    expect(parseCalls).toBeGreaterThan(0); // gate now fires on the literal-leading concat
    expect(providers).toContainEqual({ method: 'GET', path: '/api/users' });
  });

  it('parses a file that needs both the router pre-pass and the constant map once (#2393)', async () => {
    // The file has BOTH include_router and a composed route; before the single
    // parse-pass merge it was parsed twice in prepareRepo, now once.
    const { parseCalls } = await run({
      'app/main.py': [
        'from fastapi import APIRouter',
        'from .sub import sub_router',
        'router = APIRouter()',
        'API_CONST = "/y"',
        'app.include_router(sub_router, prefix="/x")',
        '@router.get(API_CONST)',
        'async def f(): return {}',
      ].join('\n'),
    });
    expect(parseCalls).toBe(1);
  });

  it('resolves a multiline (Black-formatted) literal-leading concat (#2393)', async () => {
    const { providers, parseCalls } = await run({
      'app/constants.py': 'SUFFIX = "/users"',
      'app/routes.py': [
        'from fastapi import APIRouter',
        'from .constants import SUFFIX',
        'router = APIRouter()',
        '@router.get(',
        '    "/api"',
        '    + SUFFIX',
        ')',
        'async def list_users(): return {}',
      ].join('\n'),
    });
    expect(parseCalls).toBeGreaterThan(0); // gate must fire across the line break
    expect(providers).toContainEqual({ method: 'GET', path: '/api/users' });
  });

  it('resolves a composed @app.<verb>(CONST) provider (#2393 EXPR-branch coverage)', async () => {
    const { providers } = await run({
      'app/constants.py': 'API_CONST = "/health"',
      'app/main.py': [
        'from fastapi import FastAPI',
        'from .constants import API_CONST',
        'app = FastAPI()',
        '@app.get(API_CONST)',
        'async def health(): return {}',
      ].join('\n'),
    });
    expect(providers).toContainEqual({ method: 'GET', path: '/health' });
  });
});
