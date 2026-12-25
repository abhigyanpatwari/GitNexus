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

const BUILD_DIRECTORY = /^(.*\/build)(?:\.rs|\/mod\.rs)?$/s;

function relativeSpec(spec: string): boolean {
  return (
    spec !== '' && !path.win32.isAbsolute(spec) && !spec.includes('\\') && !spec.includes('\0')
  );
}

function sourceRoot(directory: string): string | undefined {
  const at = directory.lastIndexOf('/src/');
  if (at >= 0) return directory.slice(0, at + 4);
  if (directory.startsWith('src/')) return 'src';
}

function nextOwner(
  group: readonly string[],
  base: string,
  directory: string,
  exists: (file: string) => boolean,
): { owner: boolean; child: [string, string] } | undefined {
  const last = group.at(-1);
  if (!last) return;
  const owner = last === directory + '.rs' || last === directory + '/mod.rs';
  const parent = path.posix.dirname(last);
  if (!owner && !(parent.startsWith(base + '/') && directory.startsWith(parent + '/'))) return;
  const child = selectedChild(group, exists);
  if (child) return { owner, child };
}

/** Follow declarations from a crate root only along the requested directory's
 * ancestors. An inline module can skip levels. An ambiguous parent stops the
 * walk, while an explicit #[path] can still select either spelling. */
function* buildOwners(
  directory: string,
  declarations: (file: string) => readonly RustModuleDeclaration[],
  exists: (file: string) => boolean,
): Generator<[string, string]> {
  const root = sourceRoot(directory);
  if (!root) return;
  const pending: [string, string][] = [
    [root + '/lib.rs', root],
    [root + '/main.rs', root],
  ];
  const visited = new Set<string>();
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [file, base] = next;
    const key = file + '\0' + base;
    if (visited.has(key)) continue;
    visited.add(key);
    for (const group of childGroups(file, base, declarations(file))) {
      const selected = nextOwner(group, base, directory, exists);
      if (!selected) continue;
      if (selected.owner) yield selected.child;
      else pending.push(selected.child);
    }
  }
}

// Unknown cfg_attr paths can multiply with every nested inline module.
// Bound the extra lookups even when no descendant file exists. Ordinary
// declarations always have one base and do not consume this budget.
const MAX_ALTERNATIVE_BASES = 4096;

/** Declarations arrive parent first. Only alternatives of the same body
 * share directories. The file itself has no enclosing body. */
function* childGroups(
  file: string,
  childDir: string,
  declarations: readonly RustModuleDeclaration[],
): Generator<string[]> {
  const bases = new Map<number | undefined, Set<string>>([[undefined, new Set([childDir])]]);
  const parent = path.posix.dirname(file);
  let remaining = MAX_ALTERNATIVE_BASES;
  for (const item of declarations) {
    if (item.path !== undefined && !relativeSpec(item.path)) continue;
    const dirs = bases.get(item.parentStart);
    if (!dirs) continue;
    const extra = dirs.size - 1;
    if (extra > remaining) continue;
    remaining -= extra;
    const attributes = (dir: string) => (item.owner ? dir : parent);
    if (item.bodyStart === undefined) {
      for (const dir of dirs) yield childFiles(item, dir, attributes(dir));
      continue;
    }
    const next = bases.get(item.bodyStart) ?? new Set<string>();
    for (const dir of dirs) {
      next.add(inlineDirectory(item, { childDir: dir, attributeDir: attributes(dir) }));
    }
    bases.set(item.bodyStart, next);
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

/** A package-root build.rs is a separate build-script crate. Only a
 * declared module below a source root can lift the directory ignore. */
export const rustBuildModuleDirectory: DeclaredSourceDirectory = {
  directoryName: 'build',
  directoryFor(relative) {
    const directory = BUILD_DIRECTORY.exec(relative)?.[1];
    return directory && sourceRoot(directory) ? directory : undefined;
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
