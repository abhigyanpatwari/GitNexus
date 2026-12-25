import Parser from 'tree-sitter';
import path from 'node:path';
import { SupportedLanguages } from 'gitnexus-shared';
import { getLanguageGrammar } from '../../../tree-sitter/parser-loader.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import type { DeclaredSourceDirectory } from '../../language-provider.js';
import {
  childFiles,
  inlineDirectory,
  rustModuleDeclarations,
  type RustModuleDeclaration,
} from './cargo-module-files.js';

const BUILD_DIRECTORY = /^((?:.*\/)?src\/build)(?:\.rs|\/mod\.rs)?$/s;

function relativeSpec(spec: string): boolean {
  return (
    spec !== '' && !path.win32.isAbsolute(spec) && !spec.includes('\\') && !spec.includes('\0')
  );
}

function resolvedFrom(file: string, spec: string): string | undefined {
  if (!relativeSpec(spec)) return undefined;
  return path.posix.join(path.posix.dirname(file), spec);
}

/** Parse each selected owner once, retaining the base for its plain mod
 * declarations. An explicit path uses the declaring file's directory. */
function buildOwners(
  directory: string,
  declarations: (file: string) => readonly RustModuleDeclaration[],
  exists: (file: string) => boolean,
): Map<string, string> {
  const parent = path.posix.dirname(directory);
  const fileOwner = directory + '.rs';
  const dirOwner = directory + '/mod.rs';
  const owners = new Map<string, string>();
  let implicit = false;
  for (const root of ['lib.rs', 'main.rs']) {
    const file = path.posix.join(parent, root);
    for (const item of declarations(file).filter((decl) => !decl.owner && !decl.inline)) {
      if (item.path === undefined) {
        implicit ||= item.name === 'build';
        continue;
      }
      const selected = resolvedFrom(file, item.path);
      if (selected === dirOwner || selected === fileOwner)
        owners.set(selected, path.posix.dirname(selected));
    }
  }
  // E0761 applies only to implicit lookup. An explicit path can still
  // select either file when both conventional spellings exist.
  if (!implicit) return owners;
  const hasFile = exists(fileOwner);
  const hasDirectory = exists(dirOwner);
  if (hasFile !== hasDirectory) owners.set(hasFile ? fileOwner : dirOwner, directory);
  return owners;
}

// Unknown cfg_attr paths can multiply with every nested inline module.
// Bound the extra lookups even when no descendant file exists. Ordinary
// declarations always have one base and do not consume this budget.
const MAX_ALTERNATIVE_BASES = 4096;

/** Declarations arrive parent first. Retain every possible directory for
 * an inline module. Within each one, both forms of lookup use that base. */
function* childGroups(
  file: string,
  childDir: string,
  declarations: readonly RustModuleDeclaration[],
): Generator<string[]> {
  const bases = new Map([['', new Set([childDir])]]);
  const parent = path.posix.dirname(file);
  let remaining = MAX_ALTERNATIVE_BASES;
  for (const item of declarations) {
    if (item.path !== undefined && !relativeSpec(item.path)) continue;
    const dirs = bases.get(item.owner);
    if (!dirs) continue;
    const extra = dirs.size - 1;
    if (extra > remaining) continue;
    remaining -= extra;
    const attributes = (dir: string) => (item.owner ? dir : parent);
    if (!item.inline) {
      for (const dir of dirs) yield childFiles(item, dir, attributes(dir));
      continue;
    }
    const key = [item.owner, item.name].filter(Boolean).join('::');
    const next = bases.get(key) ?? new Set<string>();
    for (const dir of dirs) {
      next.add(inlineDirectory(item, { childDir: dir, attributeDir: attributes(dir) }));
    }
    bases.set(key, next);
  }
}

function selectedChild(
  group: readonly string[],
  exists: (file: string) => boolean,
): [string, string] | undefined {
  const last = group.at(-1);
  if (!last) return;
  const selected = group.length === 1 ? group : group.filter(exists);
  if (selected.length === 1) return [selected[0], path.posix.dirname(last)];
}

/** Keep both spellings observable, but only descend through a unique
 * selection. The last spelling is either an explicit path or the directory
 * form, so its parent is the next plain module's search directory. */
function collectCandidates(
  directory: string,
  declarations: (file: string) => readonly RustModuleDeclaration[],
  exists: (file: string) => boolean,
): string[][] {
  const pending = [...buildOwners(directory, declarations, exists)];
  const visited = new Set<string>();
  const candidates: string[][] = [];
  const prefix = directory + '/';
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [file, base] = next;
    const key = file + '\0' + base;
    if (visited.has(key)) continue;
    visited.add(key);
    for (const group of childGroups(file, base, declarations(file))) {
      if (!group.every((child) => child.endsWith('.rs') && !child.startsWith('../'))) continue;
      // A #[path] may leave this directory and another may lead back.
      // Follow the intermediate through readSource's ordinary ignore rules.
      if (group.every((child) => child.startsWith(prefix)))
        candidates.push(group.map((child) => child.slice(prefix.length)));
      const child = selectedChild(group, exists);
      if (child) pending.push(child);
    }
  }
  return candidates;
}

/** A package-root build.rs is a separate build-script crate. Only the
 * conventional src/build module can lift the build directory ignore here. */
export const rustBuildModuleDirectory: DeclaredSourceDirectory = {
  directoryName: 'build',
  directoryFor(relative) {
    return BUILD_DIRECTORY.exec(relative)?.[1];
  },
  fileCandidates({ directory, readSource, exists }) {
    let parser: Parser | undefined;
    const parsed = new Map<string, readonly RustModuleDeclaration[]>();
    const declarations = (file: string) => {
      const cached = parsed.get(file);
      if (cached) return cached;
      const source = readSource(file);
      // Most leaves contain no declarations. Only the parser can admit a child.
      if (!source?.includes('mod')) {
        parsed.set(file, []);
        return [];
      }
      if (!parser) {
        parser = new Parser();
        parser.setLanguage(getLanguageGrammar(SupportedLanguages.Rust));
      }
      const { rootNode } = parseSourceSafe(parser, source);
      const items = rootNode.hasError
        ? []
        : rustModuleDeclarations(rootNode, { includeConditionalPaths: true });
      parsed.set(file, items);
      return items;
    };
    return collectCandidates(directory, declarations, exists);
  },
};
