import Parser from 'tree-sitter';
import path from 'node:path';
import { SupportedLanguages } from 'gitnexus-shared';
import { getLanguageGrammar } from '../../../tree-sitter/parser-loader.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import type { DeclaredSourceDirectory } from '../../language-provider.js';
import { rustModuleDeclarations } from './cargo-module-files.js';

const BUILD_DIRECTORY = /^((?:.*\/)?src\/build)(?:\.rs|\/mod\.rs)?$/s;

function resolvedFrom(file: string, spec: string): string | undefined {
  if (!spec || path.win32.isAbsolute(spec) || spec.includes('\\') || spec.includes('\0'))
    return undefined;
  return path.posix.join(path.posix.dirname(file), spec);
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
    const declarations = (file: string) => {
      const source = readSource(file);
      if (source === undefined) return [];
      if (!parser) {
        parser = new Parser();
        parser.setLanguage(getLanguageGrammar(SupportedLanguages.Rust));
      }
      const { rootNode } = parseSourceSafe(parser, source);
      return rootNode.hasError
        ? []
        : rustModuleDeclarations(rootNode, { includeConditionalPaths: true }).filter(
            (item) => item.owner === '' && !item.inline,
          );
    };

    const parent = path.posix.dirname(directory);
    const fileOwner = directory + '.rs';
    const dirOwner = directory + '/mod.rs';
    // A file can be reached from both crate roots. Parse it once, retaining
    // the child base that can actually contribute files under this directory.
    const owners = new Map<string, string>();
    let implicit = false;
    for (const root of ['lib.rs', 'main.rs']) {
      const file = path.posix.join(parent, root);
      for (const item of declarations(file)) {
        if (item.path === undefined) {
          if (item.name === 'build') implicit = true;
          continue;
        }
        const selected = resolvedFrom(file, item.path);
        if (selected === dirOwner || selected === fileOwner)
          owners.set(selected, path.posix.dirname(selected));
      }
    }

    // E0761 applies to implicit lookup only. An explicit #[path] selects
    // exactly one file, even if the conventional alternative also exists.
    if (implicit) {
      const hasFile = exists(fileOwner);
      const hasDirectory = exists(dirOwner);
      if (hasFile !== hasDirectory) owners.set(hasFile ? fileOwner : dirOwner, directory);
    }

    const candidates: string[][] = [];
    for (const [owner, childBase] of owners) {
      for (const item of declarations(owner)) {
        if (item.path !== undefined) {
          const child = resolvedFrom(owner, item.path);
          if (child?.startsWith(directory + '/') && child.endsWith('.rs'))
            candidates.push([child.slice(directory.length + 1)]);
        } else if (childBase === directory) {
          candidates.push([item.name + '.rs', item.name + '/mod.rs']);
        }
      }
    }
    return candidates;
  },
};
