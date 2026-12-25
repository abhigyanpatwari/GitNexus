import type Parser from 'tree-sitter';
import JS from 'tree-sitter-javascript';

export const JS_GRAMMAR = JS as Parameters<Parser['setLanguage']>[0];

// Syntax recovery also needs the grammar before scope queries are initialized.
export function jsCachedTreeMatchesGrammar(tree: unknown): boolean {
  const cached = tree as { getLanguage?(): unknown; language?: unknown } | null;
  const lang = cached?.getLanguage?.() ?? cached?.language;
  return lang === undefined || lang === null || lang === JS_GRAMMAR;
}
