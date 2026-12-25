import Parser from 'tree-sitter';
import path from 'node:path';
import { SupportedLanguages } from 'gitnexus-shared';
import { getLanguageGrammar } from '../../../tree-sitter/parser-loader.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import type { DeclaredSourceDirectory } from '../../language-provider.js';
import { rustModuleDeclarations, type RustModuleDeclaration } from './cargo-module-files.js';

const BUILD_DIRECTORY = /^((?:.*\/)?src\/build)(?:\.rs|\/mod\.rs)?$/s;

function resolvedFrom(file: string, spec: string): string | undefined {
  if (!spec || path.win32.isAbsolute(spec) || spec.includes('\\') || spec.includes('\0'))
    return undefined;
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
    for (const item of declarations(file)) {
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

    const candidates: string[][] = [];
    for (const [owner, childBase] of buildOwners(directory, declarations, exists)) {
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
