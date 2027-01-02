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
  filePath: string;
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

    const local = localModuleScopes(content, normalizedCrates);
    // Match patterns, also when rustfmt wraps the group over several lines:
    //   use crate_name::Type;
    //   use crate_name::module::Type;
    //   use crate_name::{Type1, Type2};
    //   use crate_name::module::{Type1, Type2};
    // An unfinished declaration ends before the next one, so it can't hide it.
    const useRegex =
      /(?:^|(?<=;))[\t ]*use\s+(\w+)::((?:[\p{ID_Continue}\t\r :{},*#]|\n(?![\t ]*use\s))+);/gmu;
    let match;
    while ((match = useRegex.exec(content)) !== null) {
      const crateName = match[1];
      const originalCrateName = normalizedCrates.get(crateName);
      if (!originalCrateName || local(crateName, match.index)) continue;

      const importPath = match[2].trim();

      for (const symbolName of importedNames(importPath)) {
        if (isTypeName(symbolName)) {
          results.push({ crateName: originalCrateName, symbolName, filePath: relFile });
        }
      }
    }
  }

  return results;
}

/** A line comment, the start of a block comment, a string (raw or not, closed or not) or a character. */
const RAW_STRING = /r(#*)"[\s\S]*?(?:"\1|$)/;
const STRING = /"(?:\\[\s\S]|[^"\\])*(?:"|$)/;
const CHARACTER = /'(?:\\.[^'\n]*|[^\\'\n])'/;
const COMMENT_OR_STRING = new RegExp(
  [/\/\/[^\n]*|\/\*/.source, RAW_STRING.source, STRING.source, CHARACTER.source].join('|'),
  'g',
);

/** Rust source with each comment and string replaced by a space: a `use` in one is not an import. */
function codeOnly(source: string): string {
  let code = '';
  let end = 0;
  let match;
  COMMENT_OR_STRING.lastIndex = 0;
  while ((match = COMMENT_OR_STRING.exec(source)) !== null) {
    code += `${source.slice(end, match.index)} `;
    end = COMMENT_OR_STRING.lastIndex;
    if (match[0] === '/*') end = blockCommentEnd(source, end);
    COMMENT_OR_STRING.lastIndex = end;
  }
  return code + source.slice(end);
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

// A mod item shadows a crate throughout its enclosing block, including
// imports before the declaration. Record the block once after masking strings.
function localModuleScopes(code: string, crates: ReadonlyMap<string, string>) {
  type Scope = { start: number; end: number };
  const blocks: Scope[] = [{ start: 0, end: code.length }];
  const scopes = new Map<string, Scope[]>();
  for (const token of code.matchAll(/\bmod\s+(?:r#)?(\w+)(?=\s*[;{])|[{}]/g)) {
    const name = token[1];
    if (token[0] === '{') blocks.push({ start: token.index, end: code.length });
    else if (token[0] === '}' && blocks.length > 1) {
      blocks[blocks.length - 1].end = token.index;
      blocks.pop();
    } else if (name && crates.has(name)) {
      const list = scopes.get(name) ?? [];
      list.push(blocks[blocks.length - 1]);
      scopes.set(name, list);
    }
  }
  return (name: string, offset: number) =>
    scopes.get(name)?.some(({ start, end }) => start <= offset && offset < end);
}

/** Track each enclosing group so that Color::{self, Red} imports Color and Red. */
function* importedNames(path: string): Iterable<string> {
  const parents: string[] = [];
  let start = 0;
  for (const mark of path.matchAll(/[,{}]|$/g)) {
    const delimiter = mark[0];
    const part = path.slice(start, mark.index);
    start = mark.index + 1;
    const name = part.split(/\s+as\s+/, 1)[0].trim();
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
