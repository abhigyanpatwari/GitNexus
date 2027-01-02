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
}

// Quoted text and comments do not declare dependencies. Keep executable
// interpolation bodies, including calls in nested strings and map literals.

interface QuotedText {
  end: string;
  interpolate: boolean;
  start: number;
}

function quoteAt(content: string, offset: number): QuotedText | undefined {
  const char = content[offset];
  const start = char === '~' ? offset + 2 : offset;
  const opener = content[start];
  if (opener === '"' || opener === "'") {
    const end = content.startsWith(opener.repeat(3), start) ? opener.repeat(3) : opener;
    if (char !== '~' || /[a-zA-Z]/.test(content[offset + 1])) {
      return {
        end,
        interpolate: char !== '~' || /[a-z]/.test(content[offset + 1]),
        start: start + end.length,
      };
    }
  }
  if (char !== '~') return;
  const letter = content[offset + 1];
  const pairs: Record<string, string> = {
    '<': '>',
    '{': '}',
    '(': ')',
    '[': ']',
    '/': '/',
    '|': '|',
  };
  if (!pairs[opener] || !/[a-zA-Z]/.test(letter)) return;
  return { end: pairs[opener], interpolate: letter === letter.toLowerCase(), start: offset + 3 };
}

function quotedEnd(text: string, quote: QuotedText, resumeAt?: number): number {
  let i = resumeAt ?? quote.start;
  while (i < text.length) {
    if (text[i] === '\\') i += 2;
    else if (text.startsWith(quote.end, i)) return i + quote.end.length - 1;
    else if (quote.interpolate && text.startsWith('#{', i)) return i;
    else i++;
  }
  return text.length;
}

function nonCodeEnd(content: string, i: number) {
  if (content[i] === '#') {
    const newline = content.indexOf('\n', i);
    return newline < 0 ? content.length : newline;
  }
  // A question mark ending a predicate name doesn't introduce a character.
  if (content[i] === '?' && !/[\w!?]/.test(content[i - 1] ?? '')) {
    if (content[i + 1] === '\\') return i + 3;
    const point = content.codePointAt(i + 1);
    return point !== undefined && point > 0xff_ff ? i + 3 : i + 2;
  }
  return i;
}

function closeExpression(char: string, stack: (QuotedText | null)[]) {
  return char === '}' ? stack.pop() : undefined;
}

function elixirCode(content: string): string {
  let result = '';
  let i = 0;
  const stack: (QuotedText | null)[] = [];
  while (i < content.length) {
    const c = content[i];
    const end = nonCodeEnd(content, i);
    if (end > i) {
      i = end;
      result += ' ';
      continue;
    }
    const resumed = closeExpression(c, stack);
    const quote = resumed ?? quoteAt(content, i);
    if (!quote) {
      if (c === '{' && stack.length) stack.push(null);
      result += c;
      i++;
      continue;
    }
    result += resumed ? ' ' : '""';
    i = quotedEnd(content, quote, resumed ? i + 1 : undefined) + 1;
    if (content[i - 1] === '#') {
      stack.push(quote);
      result += ' ';
      i++;
    }
  }
  return result;
}

function startsCall(source: string, offset: number) {
  const call = /(?:[A-Z]\w*\.)*[a-z_]\w*[?!]?\s*\(/y;
  call.lastIndex = offset;
  return call.test(source);
}

function collectMixDefinitions(code: string) {
  const definitions = new Map<string, string[]>();
  const markers = /\bdefp?\s+(\w+)|^[\t ]*(@\w+)[\t ]+|\bdo\b|\bfn\b|\bend\b/gm;
  let current: string | undefined;
  let start = 0;
  let blocks = 0;
  function finish(end: number) {
    if (!current) return;
    const bodies = definitions.get(current) ?? [];
    bodies.push(code.slice(start, end));
    definitions.set(current, bodies);
    current = undefined;
  }
  for (const token of code.matchAll(markers)) {
    // An atom such as `:end` never closes a function body.
    if (code[token.index - 1] === ':') continue;
    // A keyword argument (`do:`) has no matching `end`.
    if (token[0] === 'do' && code[token.index + 2] === ':') continue;
    const bodyStart = token.index + token[0].length;
    if (token[2] && !'[@('.includes(code[bodyStart]) && !startsCall(code, bodyStart)) continue;
    if (token[1] || token[2]) {
      finish(token.index);
      current = token[1] ?? token[2];
      start = bodyStart;
      blocks = 0;
    } else if (token[0] !== 'end') blocks++;
    else if (--blocks <= 0) finish(token.index);
  }
  finish(code.length);
  return definitions;
}

// A deps value can combine calls, attributes and inline lists. Only a comma
// outside the value's own brackets starts the next project option.
function* mixDependencyExpressions(code: string) {
  const option = /\bdeps\s*:\s*/g;
  while (option.exec(code)) {
    const start = option.lastIndex;
    let depth = 0;
    let end = start;
    for (; end < code.length; end++) {
      const char = code[end];
      if (depth === 0 && ',;])}'.includes(char)) break;
      if ('[({'.includes(char)) depth++;
      if ('])}'.includes(char)) depth--;
    }
    yield code.slice(start, end);
    option.lastIndex = end;
  }
}

function* depsBodies(code: string): Iterable<string> {
  const definitions = collectMixDefinitions(code);
  const pending = new Set(mixDependencyExpressions(code));
  if (!pending.size) pending.add('deps()');
  // Set iteration follows newly discovered helpers without revisiting cycles.
  for (const body of pending) {
    yield body;
    for (const ref of body.matchAll(/(?<![\w.:])(@\w+|\w+(?=\s*(?:[(),]|\+\+|$)))/g)) {
      for (const helper of definitions.get(ref[1]) ?? []) pending.add(helper);
    }
  }
}

function* dependencyLists(code: string): Iterable<[string, number]> {
  for (const body of depsBodies(code)) {
    let depth = 0;
    // Skip the outer list flattened by Enum.concat/1. Inside a dependency
    // list, count every bracket so option tuples stay nested.
    for (const token of body.matchAll(/(?<![\w.:])Enum\.concat\s*\(\s*\[(?=\s*[[@])|[[\]]/g)) {
      if (token[0] === ']') depth = Math.max(0, depth - 1);
      else if (depth > 0) depth++;
      else if (token[0] === '[') {
        yield [body, token.index + 1];
        depth = 1;
      }
    }
  }
}

function mixDependencies(code: string): string[] {
  const deps = new Set<string>();
  const versionOrOptions = /""|@\w+|\w+\s*:|\[/y;
  const versionVariable = /(?!(?:true|false|nil)\b)[a-z_]\w*[?!]?(?=\s*[,}])/y;
  function startsRequirement(source: string, offset: number) {
    versionOrOptions.lastIndex = offset;
    versionVariable.lastIndex = offset;
    return (
      versionOrOptions.test(source) || startsCall(source, offset) || versionVariable.test(source)
    );
  }
  for (const [source, start] of dependencyLists(code)) {
    let depth = 1;
    const tokens = /\[|\]|\{\s*:(\w+)\s*,\s*/g;
    tokens.lastIndex = start;
    let token;
    while ((token = tokens.exec(source)) !== null) {
      if (token[0] === '[') depth++;
      else if (token[0] === ']') depth--;
      else if (depth === 1 && startsRequirement(source, tokens.lastIndex)) deps.add(token[1]);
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

    for (const mod of referencedModules(elixirCode(content))) {
      const app = matchModuleToApp(mod, knownApps);
      if (app) results.push({ ...app, moduleName: mod });
    }
  }

  return results;
}

function resolveModule(expr: string, aliases: Map<string, string>): string {
  if (expr.startsWith('Elixir.')) return expr.slice('Elixir.'.length);
  const root = expr.split('.', 1)[0];
  return (aliases.get(root) ?? root) + expr.slice(root.length);
}

// Advance to each reference in order so a nested alias cannot escape its block.
function aliasScopes(code: string) {
  const markers =
    /(?<![\w.:])(?:def\w*|do|fn|if|unless|case|cond|receive|else|end)\b|[()[\]{};\n]/g;
  const clauseHead = /[^;\n]*?->/y;
  let marker = markers.exec(code);
  let aliases = new Map<string, string>();
  const parents: { aliases: Map<string, string>; clauses: boolean }[] = [];
  const clauseScopes = new Set<number>();
  let inline: { parent: Map<string, string>; depth: number; brackets: number } | undefined;
  let defining = false;
  let conditional = false;
  let branch: Map<string, string> | undefined;
  function handleClause(index: number) {
    const parent = parents.at(-1);
    if (!parent?.clauses) return;
    // Restore the outer aliases before the pattern as well as the body.
    // An arrow inside a new fn or do block belongs to the nested scope.
    clauseHead.lastIndex = index + 1;
    const head = clauseHead.exec(code);
    if (head && !/(?<![\w.:])(?:fn|do)(?![\w:])/.test(head[0])) aliases = new Map(parent.aliases);
  }
  function handleDelimiter(token: string, index: number) {
    if (token === ';' || token === '\n') handleClause(index);
    if (inline?.depth !== parents.length) return;
    if ('([{'.includes(token)) inline.brackets++;
    else if (')]}'.includes(token)) inline.brackets = Math.max(0, inline.brackets - 1);
    else if (inline.brackets === 0) {
      // End a one-line definition or branch at its expression boundary.
      const previous = code.slice(Math.max(0, index - 80), index).trimEnd();
      if (token === ';' || !/[,:.|+*/=<>\\-]$/.test(previous)) {
        aliases = inline.parent;
        inline = undefined;
      }
    }
  }
  function handleKeyword(token: string) {
    if (token === 'do' && (defining || conditional)) {
      // An inline definition may introduce its own aliases before the conditional.
      branch = conditional ? aliases : undefined;
      inline = { parent: inline?.parent ?? aliases, depth: parents.length, brackets: 0 };
      aliases = new Map(aliases);
      defining = false;
      conditional = false;
    } else if (token === 'else' && branch && inline?.depth === parents.length && !inline.brackets) {
      aliases = new Map(branch);
    }
  }
  function advanceMarker(token: string, index: number) {
    if (token.length === 1) {
      handleDelimiter(token, index);
    } else if (code[index + token.length] === ':') {
      handleKeyword(token);
    } else if (token === 'if' || token === 'unless') {
      conditional = true;
    } else if (token.startsWith('def')) {
      if (!/^def(?:macro)?p?$/.test(token)) return;
      aliases = inline?.parent ?? aliases;
      inline = undefined;
      defining = true;
    } else if (token === 'case' || token === 'cond' || token === 'receive') {
      clauseScopes.add(parents.length);
    } else handleBlock(token);
  }
  function handleBlock(token: string) {
    if (token === 'else') {
      aliases = new Map(parents.at(-1)?.aliases);
    } else if (token === 'end') {
      aliases = parents.pop()?.aliases ?? aliases;
      if (inline && parents.length < inline.depth) inline = undefined;
    } else {
      defining = false;
      conditional = false;
      const clauses = token === 'fn' || clauseScopes.delete(parents.length);
      parents.push({ aliases, clauses });
      aliases = new Map(aliases);
    }
  }
  return (position: number) => {
    while (marker && marker.index < position) {
      advanceMarker(marker[0], marker.index);
      marker = markers.exec(code);
    }
    return aliases;
  };
}

// Capture a full module path so a suffix is never a new root.
function* referencedModules(code: string): Iterable<string> {
  const refs = /(?<![\w.:])([A-Z]\w*(?:\.[A-Z]\w*)*(?:\.\{[^}]+\})?)/g;
  const asName = /\s*,\s*as:\s*([A-Z]\w*)/y;
  const scopeAt = aliasScopes(code);
  for (const match of code.matchAll(refs)) {
    const aliases = scopeAt(match.index);
    const before = code.slice(Math.max(0, match.index - 64), match.index);
    if (/\b(?:defmodule\s+|as:\s*)$/.test(before)) continue;
    const declared = /\balias\s+$/.test(before);
    asName.lastIndex = match.index + match[0].length;
    const rename = asName.exec(code)?.[1];
    for (const expr of expandAlias(match[1])) {
      const name = resolveModule(expr, aliases);
      if (declared) aliases.set(rename ?? name.slice(name.lastIndexOf('.') + 1), name);
      yield name;
    }
  }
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
  for (let end = moduleName.length; end > 0; end = moduleName.lastIndexOf('.', end - 1)) {
    const modulePrefix = moduleName.slice(0, end);
    const appName = knownApps.get(modulePrefix);
    if (appName !== undefined) return { appName, modulePrefix };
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

async function discoverElixirApps(repos: Record<string, string>, repoPaths: Map<string, string>) {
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
  return { appsByName, appsByGroupPath };
}

async function namespaceOwners(
  app: ElixirAppMeta,
  dependencies: ElixirAppMeta[],
  prefixes: Map<string, string | undefined>,
) {
  const owners = new Map<string, string>();
  const candidates = [...dependencies, app];
  for (const dep of candidates) owners.set(dep.modulePrefix, dep.appName);
  for (const dep of candidates) {
    if (!prefixes.has(dep.appName)) prefixes.set(dep.appName, await projectNamespace(dep));
    const prefix = prefixes.get(dep.appName);
    if (prefix) owners.set(prefix, dep.appName);
  }
  // Reserve the local namespace unless the project confirms a different one.
  if (!prefixes.get(app.appName)) owners.set(app.modulePrefix, app.appName);
  return owners;
}

export async function extractElixirWorkspaceLinks(
  repos: Record<string, string>,
  repoPaths: Map<string, string>,
  _dbExecutors?: Map<string, CypherExecutor>,
): Promise<ElixirWorkspaceResult> {
  const { appsByName, appsByGroupPath } = await discoverElixirApps(repos, repoPaths);
  const links: GroupManifestLink[] = [];
  const seen = new Set<string>();
  const prefixes = new Map<string, string | undefined>();

  for (const [, app] of appsByGroupPath) {
    const groupDeps = app.deps
      .filter((name) => name !== app.appName)
      .map((name) => appsByName.get(name))
      .filter((dep) => dep !== undefined);
    if (groupDeps.length === 0) continue;

    const knownApps = await namespaceOwners(app, groupDeps, prefixes);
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
