import Parser from 'tree-sitter';
import path from 'node:path';
import { SupportedLanguages } from 'gitnexus-shared';
import { getLanguageGrammar } from '../../../tree-sitter/parser-loader.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import type { DeclaredSourceDirectory } from '../../language-provider.js';
import { rustModuleDeclarations } from './cargo-module-files.js';
import { canonicalRustIdent, isExcludedRustItem } from './visibility.js';

const BUILD_DIRECTORY = /(?:^|\/)src\/build$/;
const PATH_LITERAL = /\bpath\s*=\s*("(?:\\.|[^"\\])*")/;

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

function literalPath(text: string): string | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'string' ? value : undefined;
  } catch {
    return undefined;
  }
}

function resolvedFrom(rootFile: string, spec: string): string | undefined {
  if (spec === '' || spec.startsWith('/') || spec.includes('\\') || spec.includes('\0'))
    return undefined;
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rootFile), spec));
  if (resolved === '..' || resolved.startsWith('../')) return undefined;
  return resolved;
}

function attributeSpecs(item: Parser.SyntaxNode): {
  readonly path?: string;
  readonly cfgAttrPaths: readonly string[];
  readonly dropped: boolean;
} {
  const cfgAttrPaths: string[] = [];
  let override: string | undefined;
  for (let node = item.previousNamedSibling; node; node = node.previousNamedSibling) {
    if (node.type === 'line_comment' || node.type === 'block_comment') continue;
    if (node.type !== 'attribute_item') break;
    const attribute = node.namedChildren[0];
    const name = attribute?.firstNamedChild?.text;
    if (name === 'path') {
      const value = attribute?.childForFieldName('value')?.text;
      const parsed = value === undefined ? undefined : literalPath(value);
      if (parsed === undefined || override !== undefined) return { cfgAttrPaths, dropped: true };
      override = parsed;
      continue;
    }
    if (name !== 'cfg_attr') continue;
    const matched = PATH_LITERAL.exec(attribute?.text ?? '');
    const parsed = matched?.[1] === undefined ? undefined : literalPath(matched[1]);
    if (parsed !== undefined) cfgAttrPaths.push(parsed);
  }
  return { path: override, cfgAttrPaths, dropped: false };
}

type BuildOwner = 'file' | 'directory' | 'either';

function ownersNamedBy(rootFile: string, directory: string, text: string): BuildOwner | undefined {
  const parser = new Parser();
  parser.setLanguage(getLanguageGrammar(SupportedLanguages.Rust));
  const { rootNode } = parseSourceSafe(parser, text);
  if (rootNode.hasError) return undefined;
  let named: BuildOwner | undefined;
  const add = (owner: BuildOwner) => {
    named = named === undefined || named === owner ? owner : 'either';
  };
  for (const item of rootNode.namedChildren) {
    if (item.type !== 'mod_item' || isExcludedRustItem(item)) continue;
    const name = item.childForFieldName('name')?.text;
    if (name === undefined || canonicalRustIdent(name) !== 'build') continue;
    if (item.childForFieldName('body') !== null) continue;
    const specs = attributeSpecs(item);
    if (specs.dropped) continue;
    const paths = [...(specs.path === undefined ? [] : [specs.path]), ...specs.cfgAttrPaths];
    if (specs.path === undefined) add('either');
    for (const spec of paths) {
      const resolved = resolvedFrom(rootFile, spec);
      if (resolved === directory + '.rs') add('file');
      if (resolved === directory + '/mod.rs') add('directory');
    }
  }
  return named;
}

function crateBuildOwner(
  directory: string,
  readSource: (relativePath: string) => string | undefined,
): BuildOwner | undefined {
  const parent = path.posix.dirname(directory);
  let named: BuildOwner | undefined;
  for (const root of ['lib.rs', 'main.rs']) {
    const rootFile = path.posix.join(parent, root);
    const text = readSource(rootFile);
    if (text === undefined) continue;
    const owner = ownersNamedBy(rootFile, directory, text);
    if (owner === undefined) continue;
    named = named === undefined || named === owner ? owner : 'either';
  }
  return named;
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
    if (!isBuildDirectory(directory)) return false;
    const owner = crateBuildOwner(directory, readSource);
    return owner === 'directory' || owner === 'either';
  },
  fileCandidates(source, { directory, readSource }) {
    if (crateBuildOwner(directory, readSource) === undefined) return [];
    return moduleDeclarations(source).map(({ name }) => [name + '.rs', name + '/mod.rs']);
  },
};
