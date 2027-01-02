import type Parser from 'tree-sitter';

/** JavaScript grammar tokens used by both class captures and syntax recovery. */
export const JS_CLASS_FIELD_DEFINITION_TYPES: ReadonlySet<string> = new Set(['field_definition']);

/** A single token can include both modifiers and trailing line breaks. */
export function staticGetterEnd(token: Parser.SyntaxNode): number | undefined {
  if (token.type === 'static get') return token.startIndex + token.text.trimEnd().length;
}
