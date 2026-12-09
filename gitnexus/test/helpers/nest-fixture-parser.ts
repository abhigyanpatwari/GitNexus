import Parser from 'tree-sitter';
import TypeScript from 'tree-sitter-typescript';
import JavaScript from 'tree-sitter-javascript';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../src/core/ingestion/languages/typescript.js';
import { extractParsedFile } from '../../src/core/ingestion/scope-extractor-bridge.js';

const tsParser = new Parser();
tsParser.setLanguage(TypeScript.typescript);
const jsParser = new Parser();
jsParser.setLanguage(JavaScript);

export function parseTypeScriptTree(source: string) {
  return tsParser.parse(source);
}

export function parseNestFixture(filePath: string, source: string) {
  const isJs = filePath.endsWith('.js');
  const tree = isJs ? jsParser.parse(source) : parseTypeScriptTree(source);
  const parsed = extractParsedFile(
    isJs ? javascriptProvider : typescriptProvider,
    source,
    filePath,
    undefined,
    tree,
  );
  if (!parsed) throw new Error(`no parsed file for ${filePath}`);
  return { tree, parsed };
}
