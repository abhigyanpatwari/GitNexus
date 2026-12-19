/**
 * Lua import-target resolver (`require`, `pcall(require, ...)`, `dofile`, `loadfile`).
 *
 * - Exact 4-parameter signature (`Function.length === 4`, NOT in `CONTEXT_LANGS`)
 * - Module-level `perFileSet` O(1) normalized-path index
 * - Zero suffix fallback (guarantees zero fabricated external import edges)
 */

import { perFileSet } from '../../utils/per-file-set.js';
import type { LuaWorkspaceConfig } from './workspace-config.js';

interface LuaFileIndex {
  /** Normalized forward-slash path -> original path in `allFilePaths`. */
  readonly byNorm: ReadonlyMap<string, string>;
}

function normalizePath(p: string): string {
  const s = p.indexOf('\\') >= 0 ? p.replace(/\\/g, '/') : p;
  return s.startsWith('./') ? s.slice(2) : s;
}

function buildLuaFileIndex(files: ReadonlySet<string>): LuaFileIndex {
  const byNorm = new Map<string, string>();
  for (const raw of files) {
    if (!raw.endsWith('.lua')) continue;
    const norm = normalizePath(raw);
    if (!byNorm.has(norm)) byNorm.set(norm, raw);
  }
  return { byNorm };
}

const getLuaFileIndex = perFileSet((files: ReadonlySet<string>) => buildLuaFileIndex(files));

function normalizeLuaSpecifier(
  targetRaw: string,
): { readonly path: string; readonly hasExplicitLuaExt: boolean } | null {
  const trimmed = targetRaw.trim().replace(/^["']|["']$/g, '');
  if (!trimmed) return null;
  // Reject absolute paths or parent-directory traversal.
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) {
    return null;
  }

  const forward = trimmed.replace(/\\/g, '/');
  if (forward.endsWith('.lua')) {
    const cleaned = forward.replace(/^\.\//, '');
    const parts = cleaned.split('/');
    if (parts.some((seg) => seg === '' || seg === '..' || seg === '.')) return null;
    return { path: cleaned, hasExplicitLuaExt: true };
  }

  // Reject explicit `..` traversal in dot/slash module specifiers.
  if (forward.includes('..')) return null;
  const normalized = forward.replace(/^\.\//, '').replace(/\./g, '/');
  const parts = normalized.split('/');
  if (parts.length === 0 || parts.some((seg) => seg === '' || seg === '.')) return null;
  return { path: normalized, hasExplicitLuaExt: false };
}

function joinClean(prefix: string, suffix: string): string {
  if (!prefix) return suffix;
  const p = prefix.endsWith('/') ? prefix.slice(0, -1) : prefix;
  const s = suffix.startsWith('/') ? suffix.slice(1) : suffix;
  return p ? `${p}/${s}` : s;
}

function probeLuaIndex(
  byNorm: ReadonlyMap<string, string>,
  spec: { readonly path: string; readonly hasExplicitLuaExt: boolean },
  fromFile: string,
  resolutionConfig?: LuaWorkspaceConfig | null,
): string | null {
  const normFrom = normalizePath(fromFile);
  const lastSlash = normFrom.lastIndexOf('/');
  const importerDir = lastSlash >= 0 ? normFrom.slice(0, lastSlash) : '';

  if (spec.hasExplicitLuaExt) {
    if (importerDir) {
      const hit = byNorm.get(`${importerDir}/${spec.path}`);
      if (hit !== undefined) return hit;
    }
    const direct = byNorm.get(spec.path);
    if (direct !== undefined) return direct;
    if (resolutionConfig) {
      for (const root of resolutionConfig.libraryRoots) {
        const hit = byNorm.get(joinClean(root, spec.path));
        if (hit !== undefined) return hit;
      }
    }
    return null;
  }

  const luaPath = `${spec.path}.lua`;
  const initPath = `${spec.path}/init.lua`;

  // 1. Configured `.luarc.json` `runtime.path` templates (e.g. `lua/?.lua`, `?/init.lua`).
  if (resolutionConfig) {
    for (const tpl of resolutionConfig.runtimePathTemplates) {
      const cand = normalizePath(tpl.replace(/\?/g, spec.path));
      const hit = byNorm.get(cand);
      if (hit !== undefined) return hit;
    }
    for (const root of resolutionConfig.libraryRoots) {
      const h1 = byNorm.get(joinClean(root, luaPath));
      if (h1 !== undefined) return h1;
      const h2 = byNorm.get(joinClean(root, initPath));
      if (h2 !== undefined) return h2;
    }
  }

  // 2. Standard Lua search roots: importerDir, workspace root, `lua/`, `src/`.
  if (importerDir) {
    const h1 = byNorm.get(`${importerDir}/${luaPath}`);
    if (h1 !== undefined) return h1;
    const h2 = byNorm.get(`${importerDir}/${initPath}`);
    if (h2 !== undefined) return h2;
  }
  const r1 = byNorm.get(luaPath);
  if (r1 !== undefined) return r1;
  const r2 = byNorm.get(initPath);
  if (r2 !== undefined) return r2;
  const l1 = byNorm.get(`lua/${luaPath}`);
  if (l1 !== undefined) return l1;
  const l2 = byNorm.get(`lua/${initPath}`);
  if (l2 !== undefined) return l2;
  const s1 = byNorm.get(`src/${luaPath}`);
  if (s1 !== undefined) return s1;
  const s2 = byNorm.get(`src/${initPath}`);
  if (s2 !== undefined) return s2;

  return null;
}

export function resolveLuaImportTarget(
  targetRaw: string,
  fromFile: string,
  allFilePaths: ReadonlySet<string>,
  resolutionConfig?: LuaWorkspaceConfig | null,
): string | null {
  const index = getLuaFileIndex(allFilePaths);

  const rockspecModules = resolutionConfig?.rockspecModules;
  const rockHit =
    rockspecModules && Object.hasOwn(rockspecModules, targetRaw)
      ? rockspecModules[targetRaw]
      : undefined;
  if (typeof rockHit === 'string' && rockHit.length > 0) {
    const hit = index.byNorm.get(normalizePath(rockHit));
    if (hit !== undefined) return hit;
  }

  const spec = normalizeLuaSpecifier(targetRaw);
  if (!spec) return null;

  return probeLuaIndex(index.byNorm, spec, fromFile, resolutionConfig);
}
