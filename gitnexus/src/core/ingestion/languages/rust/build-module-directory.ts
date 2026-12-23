import Parser from 'tree-sitter';
import path from 'node:path';
import { SupportedLanguages } from 'gitnexus-shared';
import { getLanguageGrammar } from '../../../tree-sitter/parser-loader.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import type { DeclaredSourceDirectory } from '../../language-provider.js';
import { rustModuleDeclarations } from './cargo-module-files.js';

const BUILD_DIRECTORY = /(?:^|\/)src\/build$/;

function isBuildDirectory(directory: string): boolean {
  return BUILD_DIRECTORY.test(directory);
}

function moduleDeclarations(text: string) {
  const parser = new Parser();
  parser.setLanguage(getLanguageGrammar(SupportedLanguages.Rust));
  const { rootNode } = parseSourceSafe(parser, text);
  return rootNode.hasError
    ? []
    : rustModuleDeclarations(rootNode).filter(
        (item) => item.owner === '' && !item.inline && item.path === undefined,
      );
}

function crateDeclaresBuild(
  directory: string,
  readSource: (relativePath: string) => string | undefined,
): boolean {
  const parent = path.posix.dirname(directory);
  return ['lib.rs', 'main.rs'].some((root) => {
    const text = readSource(path.posix.join(parent, root));
    return text !== undefined && moduleDeclarations(text).some((item) => item.name === 'build');
  });
}

/** The conventional module `src/build.rs` or `src/build/mod.rs` can own source
 * under `src/build/`. A package-root `build.rs` is a separate build-script
 * crate with another base. Both owner spellings together are rustc E0761. */
export const rustBuildModuleDirectory: DeclaredSourceDirectory = {
  directoryName: 'build',
  ownerFile(directory) {
    return isBuildDirectory(directory) ? directory + '.rs' : undefined;
  },
  alternateOwnerFiles(directory) {
    return isBuildDirectory(directory) ? [directory + '/mod.rs'] : [];
  },
  directoryDeclared({ directory, readSource }) {
    return isBuildDirectory(directory) && crateDeclaresBuild(directory, readSource);
  },
  fileCandidates(source, { directory, readSource }) {
    if (!crateDeclaresBuild(directory, readSource)) return [];
    return moduleDeclarations(source).map(({ name }) => [name + '.rs', name + '/mod.rs']);
  },
};
