import Parser from 'tree-sitter';
import path from 'node:path';
import { SupportedLanguages } from 'gitnexus-shared';
import { getLanguageGrammar } from '../../../tree-sitter/parser-loader.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import type { DeclaredSourceDirectory } from '../../language-provider.js';
import { rustModuleDeclarations } from './cargo-module-files.js';

/** The conventional module src/build.rs can own source under src/build/. A
 * package-root build.rs is a separate build-script crate with another base. */
export const rustBuildModuleDirectory: DeclaredSourceDirectory = {
  directoryName: 'build',
  ownerFile(directory) {
    return /(?:^|\/)src\/build$/.test(directory) ? directory + '.rs' : undefined;
  },
  fileCandidates(source, { directory, readSource, exists }) {
    const parser = new Parser();
    parser.setLanguage(getLanguageGrammar(SupportedLanguages.Rust));
    const declarations = (text: string) => {
      const { rootNode } = parseSourceSafe(parser, text);
      return rootNode.hasError
        ? []
        : rustModuleDeclarations(rootNode).filter(
            (item) => item.owner === '' && !item.inline && item.path === undefined,
          );
    };
    const parent = path.posix.dirname(directory);
    const declared = ['lib.rs', 'main.rs'].some((root) => {
      const text = readSource(path.posix.join(parent, root));
      return text !== undefined && declarations(text).some((item) => item.name === 'build');
    });
    if (!declared || exists(path.posix.join(directory, 'mod.rs'))) return [];
    return declarations(source).map(({ name }) => [name + '.rs', name + '/mod.rs']);
  },
};
