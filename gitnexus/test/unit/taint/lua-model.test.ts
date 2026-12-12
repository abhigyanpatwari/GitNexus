import { afterEach, describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SupportedLanguages } from 'gitnexus-shared';
import { runPipelineFromRepo } from '../../../src/core/ingestion/pipeline.js';
import { optionalGrammarGate } from '../../helpers/optional-grammar.js';

const luaGate = optionalGrammarGate(SupportedLanguages.Lua);

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => fs.rm(r, { recursive: true, force: true })));
});

async function runLuaPdg(files: Record<string, string>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lua-taint-'));
  roots.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(root, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content);
  }
  const result = await runPipelineFromRepo(root, () => undefined, {
    workerPoolSize: 1,
    skipGraphPhases: true,
    pdg: true,
  });
  const tainted = [...result.graph.iterRelationshipsByType('TAINTED')];
  const sanitizes = [...result.graph.iterRelationshipsByType('SANITIZES')];
  return { graph: result.graph, tainted, sanitizes };
}

describe.skipIf(luaGate.skip)('Lua taint model (LUA_TAINT_MODEL)', () => {
  it('detects command-injection (ngx.req.get_uri_args -> os.execute) and code-injection (ngx.var -> dynamic dofile)', async () => {
    const { tainted } = await runLuaPdg({
      'app.lua':
        [
          'local function h()',
          '  local a = ngx.req.get_uri_args()',
          '  os.execute(a["c"])',
          'end',
          'local function h2()',
          '  local u = ngx.var.http_user_agent',
          '  dofile(u)',
          'end',
        ].join('\n') + '\n',
    });

    expect(tainted.some((e) => e.reason?.includes('command-injection'))).toBe(true);
    expect(tainted.some((e) => e.reason?.includes('code-injection'))).toBe(true);
  });

  it('neutralizes xss when ngx is required and ngx.escape_uri is called', async () => {
    const { tainted, sanitizes } = await runLuaPdg({
      'safe.lua':
        [
          'local ngx = require("ngx")',
          'local function h3()',
          '  local r = ngx.var.http_user_agent',
          '  ngx.say(ngx.escape_uri(r))',
          'end',
        ].join('\n') + '\n',
    });

    expect(sanitizes.length).toBeGreaterThanOrEqual(1);
    expect(tainted).toHaveLength(0);
  });

  it('does NOT falsely sanitize when local ngx shadows the module without require("ngx")', async () => {
    const { tainted, sanitizes } = await runLuaPdg({
      'shadow.lua':
        [
          'local function fn(x) return x end',
          'local function h4()',
          '  local ngx = { escape_uri = fn, say = print, var = {} }',
          '  local r = ngx.var.http_user_agent',
          '  ngx.say(ngx.escape_uri(r))',
          'end',
        ].join('\n') + '\n',
    });

    expect(sanitizes).toHaveLength(0);
    expect(tainted.some((e) => e.reason?.includes('xss'))).toBe(true);
  });
});
