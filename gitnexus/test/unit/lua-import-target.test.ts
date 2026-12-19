import { afterEach, describe, it, expect } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveLuaImportTarget } from '../../src/core/ingestion/languages/lua/import-target.js';
import {
  loadLuaWorkspaceConfigUncached,
  readLuaResolutionConfigFiles,
} from '../../src/core/ingestion/languages/lua/workspace-config.js';

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((r) => fs.rm(r, { recursive: true, force: true })));
});

describe('Lua import-target resolution', () => {
  it('has exact 4-parameter signature (not in CONTEXT_LANGS)', () => {
    expect(resolveLuaImportTarget.length).toBe(4);
  });

  it('resolves dotted require, init.lua, explicit .lua dofile/loadfile, and rejects traversal', () => {
    const files = new Set([
      'main.lua',
      'a/b.lua',
      'pkg/init.lua',
      'sub/h.lua',
      'lua/mylib/util.lua',
      'src/core.lua',
    ]);

    expect(resolveLuaImportTarget('a.b', 'main.lua', files, null)).toBe('a/b.lua');
    expect(resolveLuaImportTarget('pkg', 'main.lua', files, null)).toBe('pkg/init.lua');
    expect(resolveLuaImportTarget('sub/h.lua', 'main.lua', files, null)).toBe('sub/h.lua');
    expect(resolveLuaImportTarget('mylib.util', 'main.lua', files, null)).toBe(
      'lua/mylib/util.lua',
    );
    expect(resolveLuaImportTarget('core', 'main.lua', files, null)).toBe('src/core.lua');
    expect(resolveLuaImportTarget('../../etc/passwd', 'sub/h.lua', files, null)).toBeNull();
    expect(resolveLuaImportTarget('/abs/path.lua', 'main.lua', files, null)).toBeNull();
    expect(resolveLuaImportTarget('nonexistent', 'main.lua', files, null)).toBeNull();
  });

  it('discovers and honors .luarc.json workspace.library, runtime.path, and *.rockspec build.modules', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lua-ws-cfg-'));
    roots.push(root);
    await fs.writeFile(
      path.join(root, '.luarc.json'),
      `{
        // JSONC comment
        "workspace.library": ["third_party"],
        "runtime.path": ["custom/?.lua", "custom/?/init.lua"],
      }`,
    );
    await fs.writeFile(
      path.join(root, 'demo-1.0-1.rockspec'),
      `package = "demo"
build = {
  type = "builtin",
  modules = {
    ["demo.engine"] = "lib/engine_impl.lua",
    helper = "lib/helper.lua",
  }
}`,
    );

    const discovered = await readLuaResolutionConfigFiles(root);
    expect(discovered).toContain('.luarc.json');
    expect(discovered).toContain('demo-1.0-1.rockspec');

    const cfg = loadLuaWorkspaceConfigUncached(root);
    const files = new Set([
      'main.lua',
      'third_party/ext.lua',
      'custom/mod/init.lua',
      'lib/engine_impl.lua',
      'lib/helper.lua',
    ]);

    expect(resolveLuaImportTarget('ext', 'main.lua', files, cfg)).toBe('third_party/ext.lua');
    expect(resolveLuaImportTarget('mod', 'main.lua', files, cfg)).toBe('custom/mod/init.lua');
    expect(resolveLuaImportTarget('demo.engine', 'main.lua', files, cfg)).toBe(
      'lib/engine_impl.lua',
    );
    expect(resolveLuaImportTarget('helper', 'main.lua', files, cfg)).toBe('lib/helper.lua');
  });

  it('ignores inherited Object.prototype keys in rockspecModules without throwing', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lua-ws-proto-'));
    roots.push(root);
    const cfg = loadLuaWorkspaceConfigUncached(root);
    expect(Object.getPrototypeOf(cfg.rockspecModules)).toBeNull();

    // Also test a plain-object config (e.g. after structuredClone across worker threads).
    const clonedCfg = structuredClone(cfg);
    const files = new Set(['main.lua', 'lib/util.lua']);

    for (const key of ['toString', 'constructor', 'valueOf', '__proto__']) {
      expect(resolveLuaImportTarget(key, 'main.lua', files, cfg)).toBeNull();
      expect(resolveLuaImportTarget(key, 'main.lua', files, clonedCfg)).toBeNull();
    }
  });
});
