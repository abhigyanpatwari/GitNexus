import Parser from 'tree-sitter';
import TS from 'tree-sitter-typescript';
import { afterTrivia } from './identifiers.js';
import { nestedNewChanges, validNestedNewChanges } from './nested-construction.js';
import { genericCallChanges, validGenericCalls } from './postfix-precedence.js';
import {
  htmlCommentChanges,
  legacyScriptChanges,
  validLegacyScriptChanges,
} from '../javascript/legacy-script-syntax.js';
import { anonymousDefaultChange, validAnonymousDefaultChange } from './anonymous-default.js';
import { blockChanges, validBlockChanges } from './statement-blocks.js';
import { classFieldChanges, validClassFieldChanges } from './class-field-asi.js';
import { inferChanges, validInferChanges } from './conditional-inference.js';
import {
  exportAttributeBreaks,
  exportAttributeChanges,
  importAttributeChanges,
  mergeAttributeChanges,
  validImportAttributeChanges,
} from './import-attribute-asi.js';
import {
  deferredImportChanges,
  importTypeChanges,
  rememberExportLoaders,
  rememberTypeStars,
  typeStarChanges,
  validDeferredImports,
  validImportTypeChanges,
} from './import-decomposer.js';
import { moduleExportNameChanges, validModuleExportNameChanges } from './module-export-names.js';
import { resourceChanges, validResourceChanges } from './resource-declarations.js';
import { keywordChanges, validKeywordChanges } from './contextual-keywords.js';
import { jsxChanges, validJsxChanges } from './jsx-syntax.js';
import { taggedEscapeChanges, validTaggedEscapeChanges } from './tagged-escapes.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { getTreeSitterBufferSize } from '../../constants.js';

/** Preserve the input grammar (including JSX/TSX) and the normal parser budget. */
export function reparseWithGrammar(tree: Parser.Tree, input: string): Parser.Tree | undefined {
  const grammar = (tree as Parser.Tree & { language?: Parser.Language }).language;
  if (!grammar) return undefined;
  const parser = new Parser();
  parser.setLanguage(grammar);
  return parseSourceSafe(parser, input, undefined, {
    bufferSize: getTreeSitterBufferSize(input),
  });
}

/** Replace [at, end) by a token in a temporary parser input. */
export interface Change {
  at: number;
  end: number;
  token: string;
}

function advance(point: Parser.Point, source: string, from: number, end: number): Parser.Point {
  let { row, column } = point;
  for (let i = from; i < end; i++) {
    if (source[i] === '\n') {
      row++;
      column = 0;
    } else column++;
  }
  return { row, column };
}

/** Use the grammar to validate a set of boundary repairs. Tree-sitter's Node
 * binding uses UTF-16 offsets. Undo the changes in reverse source order
 * before inspecting any children. Tree.edit updates every cached node, so
 * interleaving these operations would be quadratic on consecutive fields. */
export function reparseWithChanges(
  tree: Parser.Tree,
  source: string,
  changes: Change[],
): Parser.Tree | undefined {
  const candidate = projectSyntax(tree, source, changes);
  if (candidate && !candidate.rootNode.hasError) return candidate;
}

/** An intermediate tree can still contain errors. Only a validated, clean tree
 * may replace the original at the provider boundary. */
function projectSyntax(
  tree: Parser.Tree,
  source: string,
  changes: Change[],
): Parser.Tree | undefined {
  if (!changes.length) return;
  const chunks: string[] = [];
  const edits: Parser.Edit[] = [];
  let from = 0,
    offset = 0,
    position = { row: 0, column: 0 };
  for (const { at, end, token } of changes.sort((a, b) => a.at - b.at)) {
    if (at < from || end < at || end > source.length) return;
    chunks.push(source.slice(from, at), token);
    const startIndex = at + offset;
    const startPosition = advance(position, source, from, at);
    position = advance(startPosition, token, 0, token.length);
    edits.push({
      startIndex,
      oldEndIndex: startIndex + token.length,
      newEndIndex: end + offset,
      startPosition,
      oldEndPosition: position,
      newEndPosition: advance(startPosition, source, at, end),
    });
    offset += token.length - (end - at);
    from = end;
  }
  chunks.push(source.slice(from));
  const candidate = reparseWithGrammar(tree, chunks.join(''));
  if (!candidate) return;
  for (let i = edits.length - 1; i >= 0; i--) candidate.edit(edits[i]);
  candidate.getText = (node) => source.slice(node.startIndex, node.endIndex);
  return candidate;
}

// The TypeScript scanner can end an empty return at the last inline
// comment, leaving the comment with the line break outside the statement.
function commentedReturnEnd(comment: Parser.SyntaxNode): number | undefined {
  const statement = comment.previousSibling;
  if (statement?.type !== 'return_statement' || statement.lastChild?.type !== 'comment') return;
  const keyword = statement.firstChild;
  if (keyword?.type === 'return' && statement.namedChildren.every((n) => n.type === 'comment'))
    return keyword.endIndex;
}

// Class bodies use their own field rules.
function hasAsiComment(comment: Parser.SyntaxNode, source: string): boolean {
  const parent = comment.parent;
  // A displaced member name can wrap the comment and parameters in ERROR.
  const owner = parent?.isError ? parent.parent : parent;
  if (owner?.type === 'class_body' || owner?.type === 'abstract_method_signature') return false;
  if (
    !parent?.hasError &&
    parent?.type !== 'return_statement' &&
    parent?.type !== 'yield_expression'
  )
    return false;
  const previous = comment.previousSibling;
  return (
    !!previous && !/[\r\n\u2028\u2029]/u.test(source.slice(previous.endIndex, comment.startIndex))
  );
}

// The scanner may stop at non-ASCII whitespace before it sees the inserted
// newline. A restricted keyword needs the break before the whole trivia gap.
function asiCommentPosition(comment: Parser.SyntaxNode): number {
  let previous = comment.previousSibling;
  while (previous?.type === 'comment' && !/[\r\n\u2028\u2029]/u.test(previous.text))
    previous = previous.previousSibling;
  return previous?.type === 'return' || previous?.type === 'yield'
    ? previous.endIndex
    : comment.startIndex;
}

function hashbangChange(root: Parser.SyntaxNode, source: string): Change | undefined {
  // Both grammars can absorb the first declaration into a hashbang ending in CR, LS or PS.
  if (source.startsWith('#!')) {
    const hashbang = root.firstNamedChild;
    if (hashbang?.type === 'hash_bang_line') {
      const at = hashbang.text.search(/[\r\u2028\u2029]/u);
      if (at >= 0 && !(source[at] === '\r' && source[at + 1] === '\n'))
        return { at, end: at + 1, token: '\n' };
    }
  }
}

function lineTerminatorChanges(root: Parser.SyntaxNode, source: string): Change[] {
  const changes = exportAttributeBreaks(root, source);
  if (!source.includes('/*') || (!root.hasError && !/\b(?:return|yield)\s*\/\*/u.test(source)))
    return changes;
  for (const comment of root.descendantsOfType('comment')) {
    // ECMA-262 §§12.3–12.5. A block comment can supply the line terminator.
    if (!comment.text.startsWith('/*') || !/[\r\n\u2028\u2029]/u.test(comment.text)) continue;
    const end = commentedReturnEnd(comment);
    if (end === undefined && !hasAsiComment(comment, source)) continue;
    const at = end ?? asiCommentPosition(comment);
    changes.push({ at, end: at, token: '\n' });
  }
  return changes;
}

// Tree-sitter uses a single token for ?:, +?: and -?: in mapped types.
// Project only trivia between these tokens, keeping their original bounds.
function mappedModifierChanges(root: Parser.SyntaxNode, source: string): Change[] {
  const changes: Change[] = [];
  if (!root.hasError || !source.includes('?') || !source.includes('in')) return changes;
  function next(at: number) {
    let offset = afterTrivia(root, source, at);
    // After a misplaced '?', recovery can consume a block comment as a regex.
    while (source.startsWith('/*', offset)) {
      const end = source.indexOf('*/', offset + 2);
      if (end < 0) return source.length;
      offset = afterTrivia(root, source, end + 2);
    }
    return offset;
  }
  for (const clause of root.descendantsOfType('mapped_type_clause')) {
    const close = next(clause.endIndex);
    if (source[close] !== ']') continue;
    const first = next(close + 1);
    const signed = source[first] === '+' || source[first] === '-';
    const mark = signed ? next(first + 1) : first;
    if (source[mark] !== '?') continue;
    const end = next(mark + 1);
    const token = signed ? '?' : '';
    if (source[end] === ':' && end > first + 1 + token.length)
      changes.push({ at: first + 1, end, token });
  }
  return changes;
}

function validMappedModifierChanges(
  root: Parser.SyntaxNode,
  changes: readonly Change[],
  source: string,
) {
  return changes.every(({ at, end, token }) => {
    const mark = root.descendantForIndex(at - 1, at);
    return (
      mark.type === source[at - 1] + token + ':' &&
      mark.startIndex === at - 1 &&
      mark.endIndex === end + 1 &&
      mark.parent?.parent?.type === 'index_signature'
    );
  });
}

// In ...[T?] the grammar can start a conditional expression and consume the
// following declarations. A trailing comma disambiguates the tuple member.
function optionalTupleChanges(root: Parser.SyntaxNode, source: string): Change[] {
  const changes: Change[] = [];
  if (!root.hasError || !source.includes('...') || !source.includes('?')) return changes;
  for (const mark of root.descendantsOfType('?')) {
    const at = mark.endIndex;
    const parent = mark.parent;
    if (
      (parent?.isError || parent?.type === 'ternary_expression') &&
      source[afterTrivia(root, source, at)] === ']'
    )
      changes.push({ at, end: at, token: ',' });
  }
  return changes;
}

function validOptionalTupleChanges(
  root: Parser.SyntaxNode,
  changes: readonly Change[],
  source: string,
) {
  return changes.every(({ at }) => {
    const mark = root.descendantForIndex(at - 1, at);
    const member = mark.parent;
    if (mark.type !== '?' || member?.type !== 'optional_type') return false;
    // TypeScript requires the optional marker on the line where its type ends.
    const type = member.firstNamedChild;
    return !!type && !/[\r\n\u2028\u2029]/u.test(source.slice(type.endIndex, mark.startIndex));
  });
}

type DecoratorChange = Change & { nameEnd?: number };

// The decorator grammar can split @obj!.method() into @obj and an unrelated
// call. Only erase postfix assertions on a dotted decorator name. Arguments
// and computed keys are expressions in their own right.
function decoratorAssertions(
  root: Parser.SyntaxNode,
  source: string,
  at: number,
  changes: DecoratorChange[],
) {
  let start = at;
  while (start < source.length) {
    const name = root.descendantForIndex(start, start + 1);
    if (name.type !== 'identifier' && name.type !== 'property_identifier') return;
    let from = name.endIndex;
    let next = afterTrivia(root, source, from);
    while (
      source[next] === '!' &&
      source[next + 1] !== '=' &&
      !/[\r\n\u2028\u2029]/u.test(source.slice(from, next))
    ) {
      changes.push({ at: next, end: next + 1, token: ' ', nameEnd: name.endIndex });
      from = next + 1;
      next = afterTrivia(root, source, from);
    }
    if (source[next] !== '.') return;
    start = afterTrivia(root, source, next + 1);
  }
}

function validDecoratorAssertion(root: Parser.SyntaxNode, end: number) {
  const name = root.descendantForIndex(end - 1, end);
  if (name.endIndex !== end) return false;
  let parent = name.parent;
  while (parent?.type === 'member_expression') parent = parent.parent;
  if (parent?.type === 'call_expression') parent = parent.parent;
  return parent?.type === 'decorator';
}

// The TS grammar restricts parenthesized decorators to a few callee forms.
// A temporary callee lets it parse the enclosed expression at its original
// location. The scope query ignores the zero-width callee after projection.
function decoratorChanges(tree: Parser.Tree, source: string): DecoratorChange[] {
  const root = tree.rootNode;
  const changes: DecoratorChange[] = [];
  if (!root.hasError || !source.includes('@')) return changes;
  const language = (tree as Parser.Tree & { language?: unknown }).language;
  if (language !== TS.typescript && language !== TS.tsx) return changes;
  const assertions = source.includes('!');
  const collect = (token: Parser.SyntaxNode) => {
    const input = token.tree.rootNode;
    const at = afterTrivia(input, source, token.endIndex);
    if (source[at] === '(' && token.parent?.hasError) changes.push({ at, end: at, token: '_' });
    else if (assertions) decoratorAssertions(input, source, at, changes);
  };
  let hidden = false;
  const kinds = source.includes('`') ? ['@', 'template_string'] : '@';
  for (const token of root.descendantsOfType(kinds)) {
    if (token.type === 'template_string') hidden ||= token.text.includes('@');
    else collect(token);
  }
  // A tag's closing backtick can start a template spanning later decorators.
  // Expose those tokens once and only accept @ recognized by the grammar.
  if (!hidden) return changes;
  const exposed = projectSyntax(tree, source, changes);
  for (const token of exposed?.rootNode.descendantsOfType('@') ?? []) {
    if (root.descendantForIndex(token.startIndex).type === 'string_fragment') collect(token);
  }
  return changes;
}

function validDecoratorChanges(root: Parser.SyntaxNode, changes: readonly DecoratorChange[]) {
  return changes.every(({ at, nameEnd }) => {
    if (nameEnd !== undefined) return validDecoratorAssertion(root, nameEnd);
    const args = root.descendantForIndex(at, at + 1).parent;
    const call = args?.parent;
    const callee = call?.childForFieldName('function');
    if (
      args?.type !== 'arguments' ||
      call?.parent?.type !== 'decorator' ||
      callee?.type !== 'identifier' ||
      callee.startIndex !== at ||
      callee.endIndex !== at
    )
      return false;
    // A comma expression is valid here, but a spread, a hole, an empty
    // expression or a trailing comma is valid only in other contexts.
    const parts = args.children.slice(1, -1).filter((part) => !part.isExtra);
    return (
      parts.length % 2 === 1 &&
      parts.every((part, i) =>
        i % 2 === 0 ? part.isNamed && part.type !== 'spread_element' : part.type === ',',
      )
    );
  });
}

// A failed generic import type can absorb later declarations as parameters
// or JSX text. Only a still-damaged projection may need a second set of
// import markers. Check those markers on the same restored source ranges.
function projectBoundaries(
  tree: Parser.Tree,
  source: string,
  edits: Change[],
  hasImportType: boolean,
) {
  let result = projectSyntax(tree, source, edits);
  if (!result?.rootNode.hasError) return result;
  if (!hasImportType) return;
  const exposed: Change[] = [];
  // A TSX tag can hide both the next parameter and a later type query.
  // Never repeat a full parse for each declaration in a malformed file.
  for (let attempt = 0; attempt < 2; attempt++) {
    const hidden = importTypeChanges(result.rootNode, source);
    if (!hidden.length) return;
    edits.push(...hidden);
    exposed.push(...hidden);
    result = projectSyntax(tree, source, edits);
    if (!result) return;
    if (!result.rootNode.hasError)
      return validImportTypeChanges(result.rootNode, exposed) ? result : undefined;
  }
}

/** Combine boundary repairs. Keep the original tree if any
 * proposed boundary loses its declaration or leaves a syntax error. */
export function recoverJsTsSyntax(tree: Parser.Tree, source: string): Parser.Tree {
  // A single raw HTML comment or hashbang may contain later declarations,
  // assignments or restricted productions. Establish the lexical boundary
  // before collecting edits that depend on the exposed syntax.
  const comments = htmlCommentChanges(tree, source);
  const hashbang = hashbangChange(tree.rootNode, source);
  const headers = hashbang ? [...comments, hashbang] : comments;
  const input = headers.length ? projectSyntax(tree, source, headers) : tree;
  if (!input) return tree;
  const root = input.rootNode;
  const declaration = anonymousDefaultChange(root, source);
  const fields = classFieldChanges(root, source);
  const blocks = blockChanges(root, source);
  const inferences = inferChanges(root, source);
  const tuples = optionalTupleChanges(root, source);
  const modifiers = mappedModifierChanges(root, source);
  const attributes = importAttributeChanges(root, source);
  const names = moduleExportNameChanges(root, source);
  const stars = typeStarChanges(root, source);
  const deferred = deferredImportChanges(root, source);
  const typeImports = importTypeChanges(root, source);
  // A multiline comment before 'with' belongs to the gap being projected.
  let lines = mergeAttributeChanges(lineTerminatorChanges(root, source), attributes);
  let resources = resourceChanges(root, source);
  let keywords = keywordChanges(root, source);
  const constructors = nestedNewChanges(root, source, reparseWithGrammar);
  // A type argument recovered from a comparison can expose a call that
  // needs grouping under await or a binary operator. Use its original spans.
  const callRoot = typeImports.some((edit) => edit.token === '|')
    ? projectSyntax(input, source, typeImports)?.rootNode
    : root;
  const genericCalls = genericCallChanges(callRoot ?? root, source);
  const jsx = jsxChanges(root, source);
  const decorators = decoratorChanges(input, source);
  const escapes = taggedEscapeChanges(root, source);
  const legacyScript = legacyScriptChanges(input, source);
  const checkExports = root.hasError && source.includes('with') && source.includes('export');
  if (
    !checkExports &&
    !declaration &&
    !fields.length &&
    !blocks.length &&
    !inferences.length &&
    !tuples.length &&
    !modifiers.length &&
    !attributes.length &&
    !names.length &&
    !stars.length &&
    !deferred.length &&
    !typeImports.length &&
    !lines.length &&
    !resources.length &&
    !keywords.length &&
    !constructors &&
    !genericCalls.length &&
    !jsx.length &&
    !decorators.length &&
    !escapes.length &&
    !legacyScript.length
  )
    return root.hasError || !validLegacyScriptChanges(root, comments, source) ? tree : input;
  const project = (extra: Change[]) => {
    const edits = [
      ...headers,
      ...(declaration ? [declaration] : []),
      ...fields,
      ...blocks,
      ...inferences,
      ...tuples,
      ...modifiers,
      ...attributes,
      ...names,
      ...stars,
      ...deferred,
      ...typeImports,
      ...lines,
      ...resources,
      ...keywords,
      ...(constructors?.edits ?? []),
      ...genericCalls,
      ...jsx,
      ...decorators,
      ...escapes,
      ...legacyScript,
      ...extra,
    ];
    const result = projectBoundaries(tree, source, edits, typeImports.length > 0);
    return result && rememberTypeStars(result, stars) ? result : undefined;
  };
  const clauses = checkExports ? exportAttributeChanges(root, source, attributes, project) : [];
  if (!clauses) return tree;
  if (clauses.length) {
    lines = mergeAttributeChanges(lines, clauses);
    resources = mergeAttributeChanges(resources, clauses);
    keywords = mergeAttributeChanges(keywords, clauses);
  }
  const candidate = project(clauses);
  if (
    !candidate ||
    !validAnonymousDefaultChange(candidate.rootNode, declaration) ||
    !validClassFieldChanges(candidate.rootNode, fields) ||
    !validBlockChanges(candidate.rootNode, blocks) ||
    !validInferChanges(candidate.rootNode, inferences) ||
    !validOptionalTupleChanges(candidate.rootNode, tuples, source) ||
    !validMappedModifierChanges(candidate.rootNode, modifiers, source) ||
    !validNestedNewChanges(candidate.rootNode, constructors) ||
    !validDeferredImports(candidate.rootNode, deferred) ||
    !validImportTypeChanges(candidate.rootNode, typeImports) ||
    ((attributes.length || clauses.length || deferred.length) &&
      !validImportAttributeChanges(candidate.rootNode, attributes)) ||
    !validModuleExportNameChanges(candidate.rootNode, names) ||
    !validResourceChanges(candidate.rootNode, resources) ||
    !validKeywordChanges(candidate.rootNode, keywords, source) ||
    !validGenericCalls(candidate.rootNode, genericCalls) ||
    !validJsxChanges(candidate.rootNode, source, jsx) ||
    !validDecoratorChanges(candidate.rootNode, decorators) ||
    !validTaggedEscapeChanges(candidate.rootNode, escapes) ||
    !validLegacyScriptChanges(candidate.rootNode, comments, source) ||
    !validLegacyScriptChanges(candidate.rootNode, legacyScript, source)
  )
    return tree;
  if (clauses.length) rememberExportLoaders(candidate, clauses);
  return candidate;
}
