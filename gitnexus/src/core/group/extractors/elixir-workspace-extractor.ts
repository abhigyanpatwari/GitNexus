import fs from 'node:fs/promises';
import path from 'node:path';
import type { CypherExecutor } from '../contract-extractor.js';
import type { GroupManifestLink, ContractRole } from '../types.js';
import { findWorkspaceFiles } from './workspace-files.js';

import { logger } from '../../logger.js';
interface ElixirAppMeta {
  appName: string;
  modulePrefix: string;
  projectPrefix: string | undefined;
  groupPath: string;
  repoPath: string;
  deps: string[];
}

interface ImportedModule {
  appName: string;
  modulePrefix: string;
  moduleName: string;
  filePath: string;
}

// Mask quoted text before looking for comments, delimiters or module references.
function elixirCode(content: string): string {
  return content.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|#[^\n]*/g, (token) =>
    token.startsWith('#') ? '' : '""',
  );
}

function mixDependencies(code: string): string[] {
  const deps = new Set<string>();
  // Only literal dependency lists, inline in project/0 or returned by deps/0.
  const lists = /\b(?:deps\s*:|defp?\s+deps\b\s*(?:\(\s*\))?\s*,?\s*do\b\s*:?)\s*\[/g;
  for (const list of code.matchAll(lists)) {
    let depth = 1;
    const start = list.index + list[0].length;
    const tokens = /\[|\]|\{\s*:(\w+)\s*,\s*(?=""|@\w+|\w+\s*:|\[)/g;
    tokens.lastIndex = start;
    let token;
    while ((token = tokens.exec(code)) !== null) {
      if (token[0] === '[') depth++;
      else if (token[0] === ']') depth--;
      else if (depth === 1) deps.add(token[1]);
      if (depth === 0) break;
    }
  }
  return [...deps];
}

async function parseMixExs(
  repoPath: string,
): Promise<Pick<ElixirAppMeta, 'appName' | 'modulePrefix' | 'projectPrefix' | 'deps'> | null> {
  const mixPath = path.join(repoPath, 'mix.exs');
  let content: string;
  try {
    content = await fs.readFile(mixPath, 'utf-8');
  } catch {
    return null;
  }

  content = elixirCode(content);
  // app: :my_app
  const appMatch = content.match(/app:\s*:(\w+)/);
  if (!appMatch) return null;
  const appName = appMatch[1];

  // Derive module prefix: my_app -> MyApp
  const modulePrefix = appName
    .split('_')
    .map((s) => s.charAt(0).toUpperCase() + s.slice(1))
    .join('');

  // A project can choose another one: `mix new my_api --module MyAPI` writes MyAPI.MixProject
  const projectPrefix = /^[\t ]*defmodule\s+([A-Z][\w.]*)\.(?:MixProject|Mixfile)\b/m.exec(
    content,
  )?.[1];

  return { appName, modulePrefix, projectPrefix, deps: mixDependencies(content) };
}

// A Mix build module can have an unrelated name (Build.MixProject).
// Accept custom prefixes when their module is actually declared by the provider.
async function projectNamespace(app: ElixirAppMeta): Promise<string | undefined> {
  const prefix = app.projectPrefix;
  if (!prefix || prefix === app.modulePrefix) return undefined;
  if (prefix.replaceAll('.', '').toLowerCase() === app.modulePrefix.toLowerCase()) return prefix;
  for (const file of await findElixirFiles(app.repoPath)) {
    const source = await fs.readFile(path.join(app.repoPath, file), 'utf8').catch(() => '');
    for (const [, name] of elixirCode(source).matchAll(/\bdefmodule\s+([A-Z][\w.]*)/g)) {
      if (name === prefix || name.startsWith(prefix + '.')) return prefix;
    }
  }
  return undefined;
}

async function scanElixirImports(
  repoPath: string,
  knownApps: Map<string, string>,
): Promise<ImportedModule[]> {
  const results: ImportedModule[] = [];
  const sourceFiles = await findElixirFiles(repoPath);

  for (const relFile of sourceFiles) {
    const absPath = path.join(repoPath, relFile);
    let content: string;
    try {
      content = await fs.readFile(absPath, 'utf-8');
    } catch {
      continue;
    }

    const code = elixirCode(content);
    // Capture the whole path once, so Auth.Token inside Acme.Auth.Token
    // cannot also be attributed to a separate Auth dependency.
    const refs = /(?<![\w.])([A-Z]\w*(?:\.[A-Z]\w+)*(?:\.\{[^}]+\})?)/g;
    for (const match of code.matchAll(refs)) {
      if (/\bdefmodule\s+$/.test(code.slice(Math.max(0, match.index - 32), match.index))) continue;
      for (const mod of expandAlias(match[1])) {
        const app = matchModuleToApp(mod, knownApps);
        if (app) results.push({ ...app, moduleName: mod, filePath: relFile });
      }
    }
  }

  return results;
}

function expandAlias(expr: string): string[] {
  const braceMatch = expr.match(/^([A-Z][\w.]*)\.\{([^}]+)\}$/);
  if (braceMatch) {
    const prefix = braceMatch[1];
    return braceMatch[2]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => `${prefix}.${s}`);
  }
  return [expr];
}

function matchModuleToApp(
  moduleName: string,
  knownApps: Map<string, string>,
): { appName: string; modulePrefix: string } | null {
  for (const [modulePrefix, appName] of knownApps) {
    if (moduleName === modulePrefix || moduleName.startsWith(modulePrefix + '.')) {
      return { appName, modulePrefix };
    }
  }
  return null;
}

function extractTopModule(moduleName: string, prefix: string): string {
  const rest = moduleName.slice(prefix.length);
  if (!rest || rest === '.') return moduleName;
  const afterDot = rest.startsWith('.') ? rest.slice(1) : rest;
  const parts = afterDot.split('.');
  return `${prefix}.${parts[0]}`;
}

function findElixirFiles(repoPath: string): Promise<string[]> {
  return findWorkspaceFiles(
    repoPath,
    (name) => name !== 'mix.exs' && (name.endsWith('.ex') || name.endsWith('.exs')),
  );
}

export interface ElixirWorkspaceResult {
  links: GroupManifestLink[];
  discoveredApps: Map<string, ElixirAppMeta>;
}

export async function extractElixirWorkspaceLinks(
  repos: Record<string, string>,
  repoPaths: Map<string, string>,
  _dbExecutors?: Map<string, CypherExecutor>,
): Promise<ElixirWorkspaceResult> {
  const appsByName = new Map<string, ElixirAppMeta>();
  const appsByGroupPath = new Map<string, ElixirAppMeta>();

  for (const [groupPath] of Object.entries(repos)) {
    const repoPath = repoPaths.get(groupPath);
    if (!repoPath) continue;

    const manifest = await parseMixExs(repoPath);
    if (!manifest) continue;

    const meta: ElixirAppMeta = {
      appName: manifest.appName,
      modulePrefix: manifest.modulePrefix,
      projectPrefix: manifest.projectPrefix,
      groupPath,
      repoPath,
      deps: manifest.deps,
    };
    const existing = appsByName.get(manifest.appName);
    if (existing) {
      logger.warn(
        `[elixir-workspace-extractor] duplicate app "${manifest.appName}" in "${groupPath}" and "${existing.groupPath}" — skipping "${groupPath}"`,
      );
      continue;
    }
    appsByName.set(manifest.appName, meta);
    appsByGroupPath.set(groupPath, meta);
  }

  const links: GroupManifestLink[] = [];
  const seen = new Set<string>();
  const prefixes = new Map<string, string | undefined>();

  for (const [, app] of appsByGroupPath) {
    const groupDeps = app.deps
      .filter((name) => name !== app.appName)
      .map((name) => appsByName.get(name))
      .filter((dep) => dep !== undefined);
    if (groupDeps.length === 0) continue;

    // The prefix from the app name is set last: it wins when two projects have the same name
    const appsByPrefix = new Map<string, string>();
    for (const dep of groupDeps) {
      if (!prefixes.has(dep.appName)) prefixes.set(dep.appName, await projectNamespace(dep));
      const prefix = prefixes.get(dep.appName);
      if (prefix) appsByPrefix.set(prefix, dep.appName);
    }
    for (const dep of groupDeps) appsByPrefix.set(dep.modulePrefix, dep.appName);
    // The current application's namespace also participates in longest-prefix lookup.
    appsByPrefix.set(app.modulePrefix, app.appName);
    if (!prefixes.has(app.appName)) prefixes.set(app.appName, await projectNamespace(app));
    const local = prefixes.get(app.appName);
    if (local) appsByPrefix.set(local, app.appName);
    // Longest prefix first, so that Acme.Auth.Token belongs to Acme.Auth and not to Acme
    const knownApps = new Map([...appsByPrefix].sort(([a], [b]) => b.length - a.length));

    const imports = await scanElixirImports(app.repoPath, knownApps);

    for (const imp of imports) {
      const providerApp = appsByName.get(imp.appName);
      if (!providerApp || providerApp === app) continue;

      const topModule = extractTopModule(imp.moduleName, imp.modulePrefix);
      const key = `${app.groupPath}→${providerApp.groupPath}::${topModule}`;
      if (seen.has(key)) continue;
      seen.add(key);

      // V1: Elixir contracts use the full module name (e.g. "Core.Schema") without
      // an "appName::" prefix. resolveSymbol will query the graph with this full
      // string — resolution depends on Elixir indexer storing fully-qualified names.
      const link: GroupManifestLink = {
        from: providerApp.groupPath,
        to: app.groupPath,
        type: 'custom',
        contract: topModule,
        role: 'provider' as ContractRole,
      };
      links.push(link);
    }
  }

  return { links, discoveredApps: appsByGroupPath };
}
