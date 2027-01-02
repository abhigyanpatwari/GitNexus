import fs from 'node:fs/promises';
import path from 'node:path';
import type { CypherExecutor } from '../contract-extractor.js';
import type { GroupManifestLink, ContractRole } from '../types.js';
import { findWorkspaceSources } from './workspace-files.js';

import { logger } from '../../logger.js';
/**
 * Discover cross-crate contracts in a Rust workspace by reading each
 * member's `Cargo.toml` dependencies and scanning source files for
 * `use <workspace_dep>::<Type>` imports.
 *
 * Emits `GroupManifestLink[]` with `type: 'custom'` that feed into the
 * existing ManifestExtractor pipeline — no new matching logic needed.
 *
 * Designed for the group-level sync pipeline: it receives all repos in
 * a group and produces cross-repo links between them.
 */

interface CrateMeta {
  name: string;
  groupPath: string;
  repoPath: string;
  workspaceDeps: string[];
}

interface ImportedSymbol {
  crateName: string;
  symbolName: string;
}

/**
 * Linear-time `[package].name = "..."` lookup. The previous regex
 * `^\[package\]\s*\n(?:[^\[]*?\n)*?name\s*=\s*"([^"]+)"` had a nested
 * lazy quantifier on `\n` that CodeQL js/redos flagged as exponential
 * on inputs like `[package]\n` + many bare `\n`. We walk lines
 * explicitly: scan from the first `[package]` header until we hit the
 * next `[...]` section header, looking for the `name = "..."` line.
 * O(n) with the line count.
 *
 * Exported so the U8 ReDoS regression test can drive the production
 * line-walk directly with adversarial fixtures (multi-line strings,
 * trailing sections, etc.) instead of duplicating it inline.
 */
export function parseCargoPackageName(content: string): string | null {
  const lines = content.split('\n');
  const packageStart = lines.findIndex((l) => l.trim() === '[package]');
  if (packageStart < 0) return null;
  for (let i = packageStart + 1; i < lines.length; i++) {
    const line = lines[i].trimStart();
    if (line.startsWith('[')) break; // hit the next section header
    const m = /^name\s*=\s*"([^"]+)"/.exec(line);
    if (m) return m[1];
  }
  return null;
}

/**
 * Parse a Cargo.toml to extract the crate name and workspace dependency
 * names. Uses simple line-based parsing — no TOML library needed for
 * the subset we care about.
 */
async function parseCrateManifest(
  repoPath: string,
): Promise<{ name: string; workspaceDeps: string[] } | null> {
  const cargoPath = path.join(repoPath, 'Cargo.toml');
  let content: string;
  try {
    content = await fs.readFile(cargoPath, 'utf-8');
  } catch {
    return null;
  }

  const name = parseCargoPackageName(content) ?? '';
  const workspaceDeps: string[] = [];

  // Match dependencies that use workspace = true, which indicates they
  // are workspace-internal deps:
  //   dep_name = { workspace = true }
  //   dep_name.workspace = true
  //
  // Also match plain path dependencies:
  //   dep_name = { path = "../other" }
  const depSections = content.matchAll(
    /\[(dependencies|dev-dependencies|build-dependencies)\]\s*\n([\s\S]*?)(?=\n\[|$)/g,
  );

  for (const section of depSections) {
    const sectionBody = section[2];
    // workspace = true style
    const wsMatches = sectionBody.matchAll(
      /^(\w[\w-]*)\s*=\s*\{[^}]*workspace\s*=\s*true[^}]*\}/gm,
    );
    for (const m of wsMatches) workspaceDeps.push(m[1]);

    // dotted workspace style: dep_name.workspace = true
    const dottedMatches = sectionBody.matchAll(/^(\w[\w-]*)\.workspace\s*=\s*true/gm);
    for (const m of dottedMatches) workspaceDeps.push(m[1]);

    // path = "../other" style (local path deps within workspace)
    const pathMatches = sectionBody.matchAll(
      /^(\w[\w-]*)\s*=\s*\{[^}]*path\s*=\s*"[^"]*"[^}]*\}/gm,
    );
    for (const m of pathMatches) workspaceDeps.push(m[1]);
  }

  if (!name) return null;
  return { name, workspaceDeps: [...new Set(workspaceDeps)] };
}

/**
 * Scan Rust source files for `use <crate>::<path>::<Symbol>` patterns
 * where <crate> is a known workspace dependency.
 */
async function scanImports(repoPath: string, knownCrates: Set<string>): Promise<ImportedSymbol[]> {
  const results: ImportedSymbol[] = [];

  const normalizedCrates = new Map<string, string>();
  for (const c of knownCrates) {
    normalizedCrates.set(c.replace(/-/g, '_'), c);
  }

  const sourceFiles = await findRustFiles(repoPath);
  for (const relFile of sourceFiles) {
    const absPath = path.join(repoPath, relFile);
    let content: string;
    try {
      content = codeOnly(await fs.readFile(absPath, 'utf-8'));
    } catch {
      continue;
    }

    collectCrateImports(content, normalizedCrates, results);
  }

  return results;
}

function collectCrateImports(
  content: string,
  normalizedCrates: Map<string, string>,
  results: ImportedSymbol[],
) {
  let local: ReturnType<typeof localModuleScopes> | undefined;
  // Match patterns, also when rustfmt wraps the group over several lines:
  //   use crate_name::Type;
  //   use crate_name::module::Type;
  //   use crate_name::{Type1, Type2};
  //   use crate_name::module::{Type1, Type2};
  // An unfinished declaration ends before the next one, so it can't hide it.
  const useRegex =
    /(?:^|(?<=[;{\]]))[\t ]*use\s+(\w+)::((?:[\p{ID_Continue}\t\r :{},*#]|\n(?![\t ]*use\s))+);/gmu;
  let match;
  while ((match = useRegex.exec(content)) !== null) {
    const crateName = match[1];
    const originalCrateName = normalizedCrates.get(crateName);
    if (!originalCrateName) continue;
    local ??= localModuleScopes(content, normalizedCrates);
    if (local(crateName, match.index + match[0].indexOf('use'))) continue;

    const importPath = match[2].trim();

    for (const symbolName of importedNames(importPath)) {
      if (isTypeName(symbolName)) {
        results.push({ crateName: originalCrateName, symbolName });
      }
    }
  }
}

/** A line comment, the start of a block comment, a string (raw or not, closed or not) or a character. */
const RAW_STRING = /r(#*)"[\s\S]*?(?:"\1|$)/;
const STRING = /"(?:\\[\s\S]|[^"\\])*(?:"|$)/;
const CHARACTER = /'(?:\\.[^'\n]*|[^\\'\n])'/;
const COMMENT_OR_STRING = new RegExp(
  [/\/\/[^\n]*|\/\*/.source, RAW_STRING.source, STRING.source, CHARACTER.source].join('|'),
  'g',
);

/** Mask comments and strings. Keep opaque string IDs for comparing cfg feature names. */
function codeOnly(source: string): string {
  const literals = source.includes('cfg') ? new Map<string, number>() : undefined;
  let code = '';
  let end = 0;
  let match;
  COMMENT_OR_STRING.lastIndex = 0;
  while ((match = COMMENT_OR_STRING.exec(source)) !== null) {
    code += source.slice(end, match.index);
    const token = match[0];
    if (literals && (token.startsWith('"') || token.startsWith('r'))) {
      // Raw delimiters don't affect the value. Quote the body so a literal
      // backslash stays distinct from an escape in a cooked string.
      const key = token.startsWith('r')
        ? JSON.stringify(token.slice(token.indexOf('"') + 1, token.lastIndexOf('"')))
        : token;
      if (!literals.has(key)) literals.set(key, literals.size);
      code += `"${literals.get(key)}"`;
    } else {
      code += ' ';
    }
    end = COMMENT_OR_STRING.lastIndex;
    if (match[0] === '/*') end = blockCommentEnd(source, end);
    COMMENT_OR_STRING.lastIndex = end;
  }
  return withoutMacroArguments(code + source.slice(end));
}

// Comments and literals have already been masked. Keep macro inputs out
// of both the import scan and the local-module scope scan.
function withoutMacroArguments(code: string): string {
  if (!code.includes('!')) return code;
  const macroStart =
    /(?<!\p{ID_Continue})([_\p{ID_Start}]\p{ID_Continue}*)\s*!\s*(?:((?:r#)?[_\p{ID_Start}]\p{ID_Continue}*)\s*)?[[({]/gu;
  let result = '';
  let end = 0;
  let macro;
  while ((macro = macroStart.exec(code)) !== null) {
    // Only a macro_rules! definition has a name before the token tree.
    if (macro[2] && macro[1] !== 'macro_rules') continue;
    // A keyword followed by unary negation can also precede a block.
    if (/^(?:if|while|return|break|match|yield|in)$/.test(macro[1])) continue;
    const next = tokenTreeEnd(code, macroStart.lastIndex);
    if (next === -1) break;
    result += code.slice(end, macro.index) + ' ';
    end = next;
    macroStart.lastIndex = next;
  }
  return result + code.slice(end);
}

function tokenTreeEnd(code: string, start: number): number {
  const delimiters = /[()[\]{}]/g;
  delimiters.lastIndex = start;
  let depth = 1;
  let token;
  while ((token = delimiters.exec(code)) !== null) {
    depth += '([{'.includes(token[0]) ? 1 : -1;
    if (depth === 0) return delimiters.lastIndex;
  }
  return -1;
}

/** Block comments nest in Rust, so a pattern can't find the end of one. */
function blockCommentEnd(source: string, start: number): number {
  const mark = /\/\*|\*\//g;
  mark.lastIndex = start;
  for (let depth = 1; depth > 0; ) {
    const match = mark.exec(source);
    if (!match) return source.length;
    depth += match[0] === '/*' ? 1 : -1;
  }
  return mark.lastIndex;
}

const FIXED_CFG = new Map([
  ['any()', false],
  ['all()', true],
  ['false', false],
  ['true', true],
]);

// codeOnly has already replaced strings with opaque IDs. Only commas
// outside nested predicates separate entries in all(...) or cfg_attr(...).
function cfgOperands(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (const token of body.matchAll(/[(),]/g)) {
    if (token[0] === '(') depth++;
    else if (token[0] === ')') depth--;
    else if (depth === 0) {
      parts.push(body.slice(start, token.index));
      start = token.index + 1;
    }
  }
  if (start < body.length) parts.push(body.slice(start));
  return parts;
}

function cfgAtom(predicate: string) {
  const inverse = /^not\((.+)\)$/.exec(predicate);
  const flag = inverse?.[1] ?? predicate;
  const enabled = inverse === null;
  const value = FIXED_CFG.get(flag);
  return { flag, enabled, fixed: value === undefined ? undefined : value === enabled };
}

function* cfgAttributes(attributes: string[]): Iterable<string> {
  for (const attr of attributes) {
    if (attr.startsWith('cfg(')) yield attr.slice(4, -1);
    else if (attr.startsWith('cfg_attr(')) yield* cfgAttr(attr.slice(9, -1));
  }
}

// cfg_attr(P, cfg(Q)) keeps the item when P is false or Q is true.
function* cfgAttr(body: string): Iterable<string> {
  const [when, ...attributes] = cfgOperands(body);
  if (!when) return;
  const gate = cfgAtom(when);
  if (gate.fixed === false) return;
  for (const predicate of cfgAttributes(attributes)) {
    if (gate.fixed === true) {
      yield predicate;
      continue;
    }
    const item = cfgAtom(predicate);
    if (item.fixed === true || predicate === when) continue;
    const disabled = gate.enabled ? `not(${when})` : gate.flag;
    yield item.fixed === false || item.flag === gate.flag
      ? disabled
      : `any(${disabled},${predicate})`;
  }
}

function* cfgPredicates(attributes: string) {
  for (const attr of attributes.matchAll(/#\s*\[\s*cfg(_attr)?\s*\(([^[\]]*)\)\s*\]/g)) {
    const body = attr[2].replaceAll(/\s+/g, '');
    const predicates = attr[1] ? cfgAttr(body) : [body];
    for (const predicate of predicates) {
      if (predicate.startsWith('all(')) yield* cfgOperands(predicate.slice(4, -1));
      else yield predicate;
    }
  }
}

// A null condition is impossible. An empty map is unconditionally true.
function cfgCondition(attributes: string) {
  const required = new Map<string, boolean>();
  for (const predicate of cfgPredicates(attributes)) {
    const { flag, enabled, fixed } = cfgAtom(predicate);
    if (fixed === false || required.get(flag) === !enabled) return null;
    if (fixed === undefined) required.set(flag, enabled);
  }
  return required;
}

function itemCfg(code: string) {
  const conditions = new Map<number, ReturnType<typeof cfgCondition>>();
  // Key by the mod/use keyword, after any other attributes and visibility.
  for (const attrs of code.matchAll(/(?:#\s*\[[^[\]]*\]\s*)+(?:pub(?:\s*\([^)]*\))?\s+)?/g)) {
    if (attrs[0].includes('cfg')) {
      conditions.set(attrs.index + attrs[0].length, cfgCondition(attrs[0]));
    }
  }
  return conditions;
}

function cfgOverlap(left: ReadonlyMap<string, boolean>, right: ReadonlyMap<string, boolean>) {
  for (const [flag, value] of left) {
    if (right.get(flag) === !value) return false;
  }
  return true;
}

function cfgValue(flag: string, active: ReadonlyMap<string, boolean> | undefined) {
  const known = active?.get(flag);
  if (known !== undefined || !flag.startsWith('any(')) return known;
  // A single guaranteed alternative covers a cfg_attr implication.
  for (const predicate of cfgOperands(flag.slice(4, -1))) {
    const item = cfgAtom(predicate);
    if (item.fixed === true || active?.get(item.flag) === item.enabled) return true;
  }
  return undefined;
}

function shadowsImport(
  cfg: ReadonlyMap<string, boolean> | undefined,
  active: ReadonlyMap<string, boolean> | undefined,
  seen: Map<string, boolean>,
) {
  if (!cfg?.size) return true;
  // Drop predicates guaranteed by the import. A local module shadows every
  // active build only if nothing remains or a complementary pair covers it.
  const missing: string[] = [];
  for (const [flag, value] of cfg) {
    const enabled = cfgValue(flag, active);
    if (enabled === value) continue;
    if (enabled !== undefined) return false;
    missing.push(value ? flag : `not(${flag})`);
  }
  if (!missing.length) return true;
  const { flag, enabled } = cfgAtom(
    missing.length === 1 ? missing[0] : `all(${missing.join(',')})`,
  );
  if (seen.get(flag) === !enabled) return true;
  seen.set(flag, enabled);
  return false;
}

type Cfg = ReadonlyMap<string, boolean> | null | undefined;
type Scope = { start: number; end: number; module: number; cfg: Cfg };

function mergeCfg(parent: Cfg, item: Cfg): Cfg {
  if (parent === null || item === null) return null;
  if (!parent?.size) return item;
  if (!item?.size) return parent;
  return cfgOverlap(parent, item) ? new Map([...parent, ...item]) : null;
}

// Ordinary blocks inherit the enclosing module's names. An inline mod
// starts a fresh namespace, even when the parent has a same-named item.
function* blockScopes(code: string, conditions: ReturnType<typeof itemCfg>) {
  const root: Scope = { start: 0, end: code.length, module: -1, cfg: undefined };
  const blocks: Scope[] = [];
  const tokens = /\bmod\s+(?:r#)?(\p{ID_Continue}+)\s*([;{])|\buse\b|[{}]/gu;
  for (const token of code.matchAll(tokens)) {
    const [text, name, delimiter] = token;
    if (text === '}') {
      const block = blocks.pop();
      if (block) block.end = token.index;
      continue;
    }
    const scope = blocks.at(-1) ?? root;
    if (name || text === 'use') yield { name, index: token.index, scope };
    if (text === '{' || delimiter === '{') {
      blocks.push({
        start: token.index,
        end: code.length,
        module: name ? token.index : scope.module,
        cfg: mergeCfg(scope.cfg, conditions.get(token.index)),
      });
    }
  }
}

// A mod item shadows a crate throughout its block, including earlier imports.
function localModuleScopes(code: string, crates: ReadonlyMap<string, string>) {
  const conditions = itemCfg(code);
  const uses = new Map<number, Scope>();
  const scopes = new Map<string, { scope: Scope; cfg?: ReadonlyMap<string, boolean> }[]>();
  for (const { name, index, scope } of blockScopes(code, conditions)) {
    if (!name) {
      uses.set(index, scope);
      continue;
    }
    if (!crates.has(name)) continue;
    const cfg = conditions.get(index);
    if (cfg === null) continue;
    const list = scopes.get(name) ?? [];
    list.push({ scope, cfg });
    scopes.set(name, list);
  }
  return (name: string, offset: number) => {
    const enclosing = uses.get(offset);
    const active = mergeCfg(enclosing?.cfg, conditions.get(offset));
    if (active === null) return true;
    const candidates = scopes.get(name);
    if (!enclosing || !candidates) return false;
    const seen = new Map<string, boolean>();
    return candidates.some(
      ({ scope, cfg }) =>
        scope.module === enclosing.module &&
        scope.start <= offset &&
        offset < scope.end &&
        shadowsImport(cfg, active, seen),
    );
  };
}

/** Track each enclosing group so that Color::{self, Red} imports Color and Red. */
function* importedNames(path: string): Iterable<string> {
  const parents: string[] = [];
  let start = 0;
  for (const mark of path.matchAll(/[,{}]|$/g)) {
    const delimiter = mark[0];
    const part = path.slice(start, mark.index);
    start = mark.index + 1;
    const name = part.split(/\sas\s/, 1)[0].trim();
    if (delimiter === '{') {
      parents.push(extractSymbolName(name.replace(/::$/, '')) ?? '');
      continue;
    }
    const symbol = name === 'self' ? parents.at(-1) : extractSymbolName(name);
    if (symbol) yield symbol;
    if (delimiter === '}') parents.pop();
  }
}

/** Extract the final symbol name from a path like `module::submod::TypeName`. */
function extractSymbolName(importPath: string): string | null {
  const trimmed = importPath.trim();
  if (!trimmed || trimmed === '*' || trimmed === 'self') return null;
  const parts = trimmed.split('::');
  return parts[parts.length - 1].trim() || null;
}

/**
 * Heuristic: in Rust, types (structs, enums, traits) are PascalCase.
 * Functions and modules are snake_case. We only want types as cross-crate
 * contracts — functions are too granular and modules too broad.
 */
function isTypeName(name: string): boolean {
  return /^[A-Z][A-Za-z0-9]*$/.test(name);
}

function findRustFiles(repoPath: string): Promise<string[]> {
  return findWorkspaceSources(repoPath, 'cargo');
}

export interface RustWorkspaceResult {
  links: GroupManifestLink[];
  discoveredCrates: Map<string, CrateMeta>;
}

/**
 * Discover cross-crate contracts across all Rust repos in a group.
 *
 * Returns `GroupManifestLink[]` ready to feed into `ManifestExtractor`.
 */
export async function extractRustWorkspaceLinks(
  repos: Record<string, string>,
  repoPaths: Map<string, string>,
  _dbExecutors?: Map<string, CypherExecutor>,
): Promise<RustWorkspaceResult> {
  // Phase 1: Parse all Cargo.toml files to build crate registry
  const cratesByName = new Map<string, CrateMeta>();
  const cratesByGroupPath = new Map<string, CrateMeta>();

  for (const [groupPath] of Object.entries(repos)) {
    const repoPath = repoPaths.get(groupPath);
    if (!repoPath) continue;

    const manifest = await parseCrateManifest(repoPath);
    if (!manifest) continue;

    const meta: CrateMeta = {
      name: manifest.name,
      groupPath,
      repoPath,
      workspaceDeps: manifest.workspaceDeps,
    };
    const existing = cratesByName.get(manifest.name);
    if (existing) {
      logger.warn(
        `[rust-workspace-extractor] duplicate crate name "${manifest.name}" in "${groupPath}" and "${existing.groupPath}" — skipping "${groupPath}"`,
      );
      continue;
    }
    cratesByName.set(manifest.name, meta);
    cratesByGroupPath.set(groupPath, meta);
  }

  // Phase 2: For each crate, identify which of its workspace deps are
  // also in this group (i.e., repos we can link to)
  const links: GroupManifestLink[] = [];
  const seen = new Set<string>();

  for (const [, crate] of cratesByGroupPath) {
    const groupCrateDeps = crate.workspaceDeps.filter((d) => cratesByName.has(d));
    if (groupCrateDeps.length === 0) continue;

    // Phase 3: Scan source files for imports from workspace deps
    const knownCrates = new Set(groupCrateDeps);
    const imports = await scanImports(crate.repoPath, knownCrates);

    for (const imp of imports) {
      const providerCrate = cratesByName.get(imp.crateName);
      if (!providerCrate) continue;

      const qualifiedContract = `${imp.crateName}::${imp.symbolName}`;
      const key = `${crate.groupPath}→${providerCrate.groupPath}::${qualifiedContract}`;
      if (seen.has(key)) continue;
      seen.add(key);

      const link: GroupManifestLink = {
        from: providerCrate.groupPath,
        to: crate.groupPath,
        type: 'custom',
        contract: qualifiedContract,
        role: 'provider' as ContractRole,
      };
      links.push(link);
    }
  }

  return { links, discoveredCrates: cratesByGroupPath };
}
