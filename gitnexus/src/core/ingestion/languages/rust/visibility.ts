import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { syntaxOffsets } from '../../utils/type-parameters.js';

/** Raw and ordinary spellings address the same module. */
export const canonicalRustIdent = (name: string): string => name.replace(/^r#/, '');

/** A single const argument can be written as N or { N }. */
export function unbraceArgument(text: string): string {
  return text.startsWith('{') && text.endsWith('}') ? text.slice(1, -1).trim() : text;
}

// A character occupies one scalar or one escape. A literal line break is
// invalid and must not pair a quote in a comment with one on the next line.
const RUST_CHAR_OR_QUOTE = /'(?:[^'\\\r\n]|\\(?:x[\da-fA-F]{2}|u\{[\da-fA-F_]+\}|.))'|'/uy;

function rustBlockCommentEnd(text: string, start: number): number {
  const marker = /\/\*|\*\//g;
  marker.lastIndex = start + 2;
  let depth = 1;
  for (let match = marker.exec(text); match; match = marker.exec(text)) {
    depth += match[0] === '/*' ? 1 : -1;
    if (depth === 0) return marker.lastIndex;
  }
  return text.length;
}

function rustOpaqueEnd(text: string, token: RegExpExecArray): number {
  const start = token.index;
  switch (token[0]) {
    case '/*':
      return rustBlockCommentEnd(text, start);
    case '//': {
      const end = text.indexOf('\n', start + 2);
      return end < 0 ? text.length : end;
    }
    case "'":
      RUST_CHAR_OR_QUOTE.lastIndex = start;
      return start + (RUST_CHAR_OR_QUOTE.exec(text)?.[0].length ?? 1);
    case '"':
      for (let i = start + 1; i < text.length; i++) {
        if (text[i] === '"') return i + 1;
        if (text[i] === '\\') i++;
      }
      return text.length;
    default: {
      // Raw strings close with the opening number of hashes, even after a backslash.
      const close = '"' + token[1];
      const end = text.indexOf(close, start + token[0].length);
      return end < 0 ? text.length : end + close.length;
    }
  }
}

/** A quote inside a comment or a comment marker in a raw string belongs
 * to that token. Skip complete tokens without changing source offsets. */
function* rustTypeOffsets(text: string, start: number): Generator<number> {
  const marker = /\/[*/]|r(#{0,255})"|["']/g;
  marker.lastIndex = start;
  let cursor = start;
  for (let token = marker.exec(text); token; token = marker.exec(text)) {
    while (cursor < token.index) yield cursor++;
    cursor = rustOpaqueEnd(text, token);
    marker.lastIndex = cursor;
  }
  while (cursor < text.length) yield cursor++;
}

export function rustSyntaxOffsets(text: string, start = 0): Generator<number> {
  return /['"/]/.test(text) ? rustTypeOffsets(text, start) : syntaxOffsets(text, start);
}

/** A nested array or a character constant can contain its own semicolon. */
export function arrayLengthSeparator(content: string): number {
  let depth = 0;
  for (const offset of rustSyntaxOffsets(content)) {
    const char = content[offset];
    if ('([{'.includes(char)) depth++;
    else if (')]}'.includes(char)) depth--;
    else if (char === ';' && depth === 0) return offset;
  }
  return -1;
}

const isComment = (node: SyntaxNode): boolean =>
  node.type === 'block_comment' || node.type === 'line_comment';

/** Read identifier and punctuation tokens without whitespace or comment trivia. */
export function rustVisibilityTokens(node: SyntaxNode): string {
  if (isComment(node)) return '';
  if (node.childCount === 0) return node.text;
  return node.children.map(rustVisibilityTokens).join('');
}

const CONSTANT_CFG = new Map([
  ['true', true],
  ['false', false],
]);

/** Evaluate only predicates whose result is independent of the build configuration. */
export function cfgPredicate(tokens: readonly SyntaxNode[]): boolean | undefined {
  const [name, operands] = tokens;
  if (tokens.length === 1) return CONSTANT_CFG.get(name.text);
  if (tokens.length !== 2 || operands?.type !== 'token_tree') return undefined;
  const values = cfgOperands(operands).map(cfgPredicate);
  // A raw operator still names all/any/not. Only bare true and false above
  // are boolean literals (r#true is a configuration option).
  switch (canonicalRustIdent(name.text)) {
    case 'all':
      if (values.includes(false)) return false;
      return values.includes(undefined) ? undefined : true;
    case 'any':
      if (values.includes(true)) return true;
      return values.includes(undefined) ? undefined : false;
    case 'not':
      if (values.length === 1 && values[0] !== undefined) return !values[0];
      return undefined;
    default:
      return undefined;
  }
}

export function cfgOperands(tree: SyntaxNode): SyntaxNode[][] {
  const groups: SyntaxNode[][] = [];
  let tokens: SyntaxNode[] = [];
  for (const token of tree.children.slice(1, -1)) {
    if (isComment(token)) continue;
    if (token.type === ',') {
      groups.push(tokens);
      tokens = [];
    } else {
      tokens.push(token);
    }
  }
  if (tokens.length > 0) groups.push(tokens);
  return groups;
}

/** A nested cfg applies only when every enclosing cfg_attr predicate holds. */
function* cfgGates(
  name: string | undefined,
  args: SyntaxNode | null | undefined,
  conditional = false,
): Generator<boolean | undefined> {
  if (!args || !name) return;
  const key = canonicalRustIdent(name);
  if (key !== 'cfg' && key !== 'cfg_attr') return;
  const [predicate, ...attributes] = cfgOperands(args);
  const enabled = cfgPredicate(predicate ?? []);
  if (key === 'cfg') {
    yield conditional && enabled !== true ? undefined : enabled;
    return;
  }
  if (enabled === false) return;
  for (const [attribute, tree] of attributes) {
    yield* cfgGates(attribute?.text, tree, conditional || enabled === undefined);
  }
}

export function* outerAttributes(node: SyntaxNode): Generator<SyntaxNode> {
  for (let attr = node.previousNamedSibling; attr; attr = attr.previousNamedSibling) {
    if (isComment(attr)) continue;
    if (attr.type !== 'attribute_item') break;
    const first = attr.firstNamedChild;
    const spec =
      first?.type === 'attribute'
        ? first
        : attr.namedChildren.find((child) => child.type === 'attribute');
    if (spec) yield spec;
  }
}

/** All attributes of a selected cfg_attr apply together. A false gate
 * removes the whole item, including any sibling path or macro attribute. */
export function rustAttributesExcludeItem(attributes: readonly (readonly SyntaxNode[])[]): boolean {
  return attributes.some(([attr, tree]) => [...cfgGates(attr?.text, tree)].includes(false));
}

/** Whether the attribute is selected by cfg_attr. Unknown build predicates
 * can hide a prelude, but cannot prove that a macro is exported. */
export function rustAttributeMatches(
  name: string | undefined,
  args: SyntaxNode | null | undefined,
  wanted: string,
  allowUnknown: boolean,
): boolean {
  if (name === wanted) return true;
  if (name !== 'cfg_attr' || !args) return false;
  const [predicate, ...attributes] = cfgOperands(args);
  const enabled = cfgPredicate(predicate ?? []);
  if (!(enabled ?? allowUnknown)) return false;
  if (rustAttributesExcludeItem(attributes)) return false;
  return attributes.some(([attr, tree]) =>
    rustAttributeMatches(attr?.text, tree, wanted, allowUnknown),
  );
}

export function rustExportsMacro(node: SyntaxNode): boolean {
  for (const spec of outerAttributes(node)) {
    if (
      rustAttributeMatches(
        spec.firstNamedChild?.text,
        spec.childForFieldName('arguments'),
        'macro_export',
        false,
      )
    ) {
      return !isExcludedRustItem(node);
    }
  }
  return false;
}

export function* rustCfgAttributes(node: SyntaxNode): Generator<boolean | undefined> {
  for (const spec of outerAttributes(node))
    yield* cfgGates(spec.firstNamedChild?.text, spec.childForFieldName('arguments'));
}

export function isExcludedRustItem(node: SyntaxNode): boolean {
  for (const enabled of rustCfgAttributes(node)) if (enabled === false) return true;
  return false;
}
