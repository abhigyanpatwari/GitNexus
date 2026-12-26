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
import { cargoTargetRoots } from './cargo-targets.js';

const BUILD_DIRECTORY = /^((?:.*\/)?build)(?:\.rs|\/mod\.rs)?$/s;

function relativeSpec(spec: string): boolean {
  return spec !== '' && !path.isAbsolute(spec) && !spec.includes('\\') && !spec.includes('\0');
}

function sourceRoot(directory: string): string | undefined {
  const at = directory.lastIndexOf('/src/');
  if (at >= 0) return directory.slice(0, at + 4);
  if (directory.startsWith('src/')) return 'src';
}

type DirectoryContext = Parameters<DeclaredSourceDirectory['fileCandidates']>[0];

/** Cargo infers executable targets from a single directory level. */
function* inferredBinaries(directory: string, { readDirectory, exists }: DirectoryContext) {
  for (const name of readDirectory?.(directory) ?? []) {
    if (name.startsWith('.') || !relativeSpec(name)) continue;
    const file = directory + '/' + name;
    if (name.endsWith('/')) {
      if (exists(file + 'main.rs', 'probe')) yield file + 'main.rs';
    } else if (name.endsWith('.rs')) yield file;
  }
}

/** A module can itself be named src. Try every enclosing source root,
 * using the same manifest paths and automatic target rules as resolution. */
function moduleRoots(context: DirectoryContext): string[][] {
  const { directory, readSource } = context;
  const roots: string[][] = [];
  for (let root = sourceRoot(directory); root; root = sourceRoot(root)) {
    const manifest = path.posix.join(path.posix.dirname(root), 'Cargo.toml');
    const content = readSource(manifest);
    const targets =
      content === undefined
        ? undefined
        : cargoTargetRoots(manifest, content, {
            binaries: (folder) => inferredBinaries(folder, context),
          });
    for (const file of targets ?? [root + '/lib.rs', root + '/main.rs']) {
      // A crate root named build.rs is not itself a module declaration.
      if (file === directory + '.rs' || file.startsWith(directory + '/')) continue;
      if (file.endsWith('.rs') && relativeSpec(file) && !file.startsWith('../')) roots.push([file]);
    }
  }
  return roots;
}

type Declarations = (file: string, base: string) => readonly RustModuleDeclaration[];

/** Yield the children declared by each owner. An inline body has no file
 * of its own, so its declarations can enter the directory directly. */
function* buildOwners(
  directory: string,
  pending: string[][],
  declarations: Declarations,
  exists: (file: string, mode?: 'probe') => boolean,
): Generator<string[]> {
  const siblings: string[][] = [];
  const queueOwner = (group: string[]) => {
    const last = group.at(-1);
    if (!last || last.startsWith('../')) return;
    const parent = path.posix.dirname(last);
    if (group.length === 1 || parent === directory || directory.startsWith(parent + '/')) {
      pending.push(group);
    } else siblings.push(group);
  };
  const visited = new Set<string>();
  const flat = directory + '.rs';
  const nested = directory + '/mod.rs';
  const parent = path.posix.dirname(flat);
  let redirectedChildren: boolean | undefined;
  let sibling = 0;
  const nextSibling = () => {
    if (sibling === siblings.length) return;
    // mod.rs has just one base. A plain build.rs can also be reached by
    // #[path], which looks up its children beside the file. Probe those
    // names before walking unrelated modules, even when absent, so the
    // watcher will reconsider this shortcut when a child appears.
    if (visited.has(nested + '\0' + directory) && !exists(flat, 'probe')) return;
    if (visited.has(flat + '\0' + directory)) {
      if (visited.has(flat + '\0' + parent)) return;
      redirectedChildren ??= declarations(flat, directory).some(
        (item) =>
          item.bodyStart !== undefined ||
          (item.path === undefined &&
            childFiles(item, parent, parent).some((file) => exists(file, 'probe'))),
      );
      if (!redirectedChildren) return;
    }
    return siblings[sibling++];
  };
  for (;;) {
    const candidate = pending.pop() ?? nextSibling();
    if (!candidate) return;
    const next = selectedChild(candidate, exists);
    if (!next) continue;
    const [file, base] = next;
    const key = file + '\0' + base;
    if (visited.has(key)) continue;
    visited.add(key);
    const owner = file === flat || file === nested;
    for (const group of childGroups(file, base, declarations(file, base))) {
      // The directory-form owner itself must pass readSource before it
      // can be admitted. Keep both child spellings together for E0761.
      if (owner || (group[0] !== nested && group[0]?.startsWith(directory + '/'))) yield group;
      else queueOwner(group);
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
  const selected = group.length === 1 ? group : group.filter((file) => exists(file));
  if (selected.length === 1) return [selected[0], path.posix.dirname(last)];
}

/** Keep both spellings observable, but only descend through a unique
 * selection. The last spelling is either an explicit path or the directory
 * form, so its parent is the next plain module's search directory. */
function collectCandidates(
  directory: string,
  roots: string[][],
  declarations: Declarations,
  exists: (file: string) => boolean,
): string[][] {
  const pending = [...buildOwners(directory, roots, declarations, exists)];
  const visited = new Set<string>();
  const candidates: string[][] = [];
  const prefix = directory + '/';
  for (let group = pending.pop(); group; group = pending.pop()) {
    if (!group.every((child) => child.endsWith('.rs') && !child.startsWith('../'))) continue;
    // A #[path] may leave this directory and another may lead back.
    // Follow the intermediate through readSource's ordinary ignore rules.
    if (group.every((child) => child.startsWith(prefix)))
      candidates.push(group.map((child) => child.slice(prefix.length)));
    const next = selectedChild(group, exists);
    if (!next) continue;
    const [file, base] = next;
    const key = file + '\0' + base;
    if (visited.has(key)) continue;
    visited.add(key);
    for (const child of childGroups(file, base, declarations(file, base))) pending.push(child);
  }
  return candidates;
}

/** An unadorned `mod build;` cannot lead anywhere when both files are
 * absent. This shortcut only rules out a lone declaration. Attributes,
 * inline children and other routes still go through the parser. */
function onlyMissingBuild(source: string): boolean {
  return (
    !source.includes('path') &&
    source.indexOf('mod') === source.lastIndexOf('mod') &&
    /\bmod\s+(?:r#)?build\s*;/u.test(source)
  );
}

/** A package-root build.rs is a separate build-script crate. Only a
 * declared module below a source root can lift the directory ignore. */
export const rustBuildModuleDirectory: DeclaredSourceDirectory = {
  directoryName: 'build',
  directoryFor(relative, watching) {
    const directory = BUILD_DIRECTORY.exec(relative)?.[1];
    return directory && (watching || sourceRoot(directory)) ? directory : undefined;
  },
  fileCandidates(context) {
    const { directory, readSource, exists, watchPresence } = context;
    if (!sourceRoot(directory)) {
      // A custom Cargo target can live anywhere. A second spelling can
      // invalidate its calls without admitting any generated output.
      if (exists(directory + '.rs')) watchPresence?.(directory + '/mod.rs');
      return [];
    }
    // An inline module can select children without either conventional file.
    const missing = !exists(directory + '.rs', 'probe') && !exists(directory + '/mod.rs', 'probe');
    if (missing) {
      watchPresence?.(directory + '.rs');
      watchPresence?.(directory + '/mod.rs');
    }
    const missingBase = missing ? path.posix.dirname(directory) : undefined;
    let parser: Parser | undefined;
    const parsed = new Map<string, readonly RustModuleDeclaration[]>();
    const declarations: Declarations = (file, base) => {
      const cached = parsed.get(file);
      if (cached) return cached;
      const source = readSource(file);
      // Most leaves contain no declarations. Only the parser can admit a child.
      if (!source?.includes('mod')) {
        parsed.set(file, []);
        return [];
      }
      // The same file can have another child base through #[path].
      if (base === missingBase && onlyMissingBuild(source)) return [];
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
    return collectCandidates(directory, moduleRoots(context), declarations, exists);
  },
};
