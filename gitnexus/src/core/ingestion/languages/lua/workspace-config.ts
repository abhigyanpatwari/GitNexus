/**
 * Lua workspace resolution config loader (`.luarc.json` & `*.rockspec`).
 *
 * Produces a plain, `structuredClone`-safe `LuaWorkspaceConfig` without
 * importing `jsonc-parser` (parse-cache identity contract).
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export interface LuaWorkspaceConfig {
  readonly repoPath: string;
  readonly libraryRoots: readonly string[];
  readonly runtimePathTemplates: readonly string[];
  readonly rockspecModules: Readonly<Record<string, string>>;
}

const MAX_CONFIG_BYTES = 512 * 1024;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.gitnexus', 'dist', 'build', 'vendor']);
const configCache = new Map<string, LuaWorkspaceConfig>();

function normalizeRelPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

/** Strip JSONC line/block comments and trailing commas without importing `jsonc-parser`. */
function stripJsonc(raw: string): string {
  let out = '';
  let i = 0;
  const len = raw.length;
  let inString = false;
  while (i < len) {
    const ch = raw[i];
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < len) {
        out += raw[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '/') {
      while (i < len && raw[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '*') {
      i += 2;
      while (i < len && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function parseLuarcJson(
  rawText: string,
  baseDirRel: string,
  libraryRoots: Set<string>,
  runtimePathTemplates: Set<string>,
): void {
  let parsed: Record<string, unknown>;
  try {
    const cleaned = stripJsonc(rawText);
    const obj = JSON.parse(cleaned);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return;
    parsed = obj as Record<string, unknown>;
  } catch {
    return;
  }

  const addLib = (entry: unknown): void => {
    if (typeof entry !== 'string') return;
    const trimmed = entry.trim();
    if (!trimmed || trimmed.startsWith('$') || path.isAbsolute(trimmed)) return;
    const joined = normalizeRelPath(baseDirRel ? `${baseDirRel}/${trimmed}` : trimmed);
    if (joined && !joined.startsWith('..')) libraryRoots.add(joined);
  };

  const addTemplate = (entry: unknown): void => {
    if (typeof entry !== 'string') return;
    const trimmed = entry.trim().replace(/\\/g, '/');
    if (trimmed.includes('?')) {
      runtimePathTemplates.add(trimmed);
    }
  };

  // Both nested `{ workspace: { library: [...] }, runtime: { path: [...] } }`
  // and flat `{ "workspace.library": [...], "runtime.path": [...] }` forms.
  const flatLibs = parsed['workspace.library'];
  if (Array.isArray(flatLibs)) for (const e of flatLibs) addLib(e);
  const ws = parsed['workspace'];
  if (ws && typeof ws === 'object' && !Array.isArray(ws)) {
    const libs = (ws as Record<string, unknown>)['library'];
    if (Array.isArray(libs)) for (const e of libs) addLib(e);
  }

  const flatPath = parsed['runtime.path'];
  if (Array.isArray(flatPath)) for (const e of flatPath) addTemplate(e);
  const rt = parsed['runtime'];
  if (rt && typeof rt === 'object' && !Array.isArray(rt)) {
    const rtPath = (rt as Record<string, unknown>)['path'];
    if (Array.isArray(rtPath)) for (const e of rtPath) addTemplate(e);
  }
}

/**
 * Parse `build = { modules = { ["mod.name"] = "path/to/file.lua", foo = "src/foo.lua" } }`
 * from a LuaRocks `.rockspec` file (plain text scan, zero execution).
 */
function parseRockspec(
  rawText: string,
  baseDirRel: string,
  rockspecModules: Record<string, string>,
): void {
  const modulesIdx = rawText.search(/\bmodules\s*=\s*\{/);
  if (modulesIdx < 0) return;
  const openBrace = rawText.indexOf('{', modulesIdx);
  if (openBrace < 0) return;

  // Match balanced `{ ... }` block for `modules = { ... }`.
  let depth = 0;
  let endBrace = -1;
  let inQuote: string | null = null;
  for (let i = openBrace; i < rawText.length; i++) {
    const ch = rawText[i];
    if (inQuote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === '-' && rawText[i + 1] === '-') {
      while (i < rawText.length && rawText[i] !== '\n') i++;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        endBrace = i;
        break;
      }
    }
  }
  if (endBrace < 0) return;

  const body = rawText.slice(openBrace + 1, endBrace);
  const entryRe = /(?:\[\s*["']([^"']+)["']\s*\]|([A-Za-z_][A-Za-z0-9_]*))\s*=\s*["']([^"']+)["']/g;
  let m: RegExpExecArray | null;
  while ((m = entryRe.exec(body)) !== null) {
    const modName = m[1] ?? m[2];
    const relTarget = m[3];
    if (!modName || !relTarget) continue;
    const norm = normalizeRelPath(baseDirRel ? `${baseDirRel}/${relTarget}` : relTarget);
    if (norm && !norm.startsWith('..') && !Object.hasOwn(rockspecModules, modName)) {
      rockspecModules[modName] = norm;
    }
  }
}

function discoverConfigFilesSync(repoPath: string): string[] {
  const found: string[] = [];
  if (!repoPath || !fs.existsSync(repoPath)) return found;

  const walk = (dir: string, relDir: string, depth: number): void => {
    if (depth > 3) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        walk(
          path.join(dir, entry.name),
          relDir ? `${relDir}/${entry.name}` : entry.name,
          depth + 1,
        );
      } else if (
        entry.isFile() &&
        (entry.name === '.luarc.json' || entry.name.endsWith('.rockspec'))
      ) {
        found.push(relDir ? `${relDir}/${entry.name}` : entry.name);
      }
    }
  };
  walk(repoPath, '', 0);
  return found;
}

export function loadLuaWorkspaceConfigUncached(repoPath: string): LuaWorkspaceConfig {
  const libraryRoots = new Set<string>();
  const runtimePathTemplates = new Set<string>();
  const rockspecModules: Record<string, string> = Object.create(null);

  for (const relPath of discoverConfigFilesSync(repoPath)) {
    const absPath = path.join(repoPath, relPath);
    try {
      const stat = fs.statSync(absPath);
      if (stat.size > MAX_CONFIG_BYTES) continue;
      const text = fs.readFileSync(absPath, 'utf8');
      const slash = relPath.lastIndexOf('/');
      const baseDirRel = slash >= 0 ? relPath.slice(0, slash) : '';
      if (relPath === '.luarc.json' || relPath.endsWith('/.luarc.json')) {
        parseLuarcJson(text, baseDirRel, libraryRoots, runtimePathTemplates);
      } else if (relPath.endsWith('.rockspec')) {
        parseRockspec(text, baseDirRel, rockspecModules);
      }
    } catch {
      // Unreadable config file is ignored fail-safe.
    }
  }

  const config: LuaWorkspaceConfig = {
    repoPath,
    libraryRoots: [...libraryRoots],
    runtimePathTemplates: [...runtimePathTemplates],
    rockspecModules,
  };
  configCache.set(repoPath, config);
  return config;
}

export function loadLuaWorkspaceConfig(repoPath: string): LuaWorkspaceConfig {
  const cached = configCache.get(repoPath);
  if (cached) return cached;
  return loadLuaWorkspaceConfigUncached(repoPath);
}

export async function readLuaResolutionConfigFiles(repoPath: string): Promise<readonly string[]> {
  if (!repoPath) return [];
  try {
    await fsp.access(repoPath);
  } catch {
    return [];
  }
  return discoverConfigFilesSync(repoPath);
}
