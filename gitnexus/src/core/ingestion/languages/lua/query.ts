/**
 * Lazy Lua tree-sitter parser + scope query singleton.
 *
 * Function name `getLuaScopeQuery` ends in `ScopeQuery` so
 * `grammar-literal-validation.test.ts` Mode 3 validates `LUA_SCOPE_QUERY`.
 */

import Parser from 'tree-sitter';
import { SupportedLanguages } from 'gitnexus-shared';
import { getLanguageGrammar } from '../../../tree-sitter/parser-loader.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';

export const LUA_SCOPE_QUERY = `
(chunk) @scope.module
(function_declaration) @scope.function
(function_definition) @scope.function
`;

let _parser: Parser | null = null;
let _scopeQuery: Parser.Query | null = null;

export function getLuaScopeQuery(): Parser.Query | null {
  if (_scopeQuery) return _scopeQuery;
  const grammar = getLanguageGrammar(SupportedLanguages.Lua);
  if (!grammar) return null;
  const parser = new Parser();
  parser.setLanguage(grammar);
  const query = new Parser.Query(grammar, LUA_SCOPE_QUERY);
  _parser = parser;
  _scopeQuery = query;
  return _scopeQuery;
}

export function parseLuaTree(sourceText: string): Parser.Tree | null {
  if (!getLuaScopeQuery() || !_parser) return null;
  return parseSourceSafe(_parser, sourceText);
}
