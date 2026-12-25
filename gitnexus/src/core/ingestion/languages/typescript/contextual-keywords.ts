import type Parser from 'tree-sitter';
import { hasEsmSyntax } from '../../ts-js-export-marker.js';
import { FUNCTION_NODE_TYPES } from '../../utils/ast-helpers.js';
import { jsCachedTreeMatchesGrammar } from '../javascript/grammar.js';
import { isField } from './class-field-asi.js';
import { boundNames } from './local-loaders.js';
import type { Change } from './syntax-recovery.js';

const escapedYield = String.raw`\u0079ield`;
const escapedAwait = String.raw`\u0061wait`;
const escapedOf = String.raw`\u006ff`;

export function strictBody(body: Parser.SyntaxNode | null): boolean {
  if (!body) return false;
  for (let statement = body.firstNamedChild; statement; statement = statement.nextNamedSibling) {
    if (
      statement.type === 'comment' ||
      statement.type === 'html_comment' ||
      statement.type === 'hash_bang_line'
    )
      continue;
    if (statement.type !== 'expression_statement') break;
    const directive = statement.firstNamedChild;
    if (directive?.type !== 'string') break;
    if (directive.text === '"use strict"' || directive.text === "'use strict'") return true;
  }
  return false;
}

type ScriptContext = {
  directives: boolean;
  declaresAwait: boolean;
};

function declaresAwait(statement: Parser.SyntaxNode): boolean {
  if (
    statement.type === 'function_declaration' ||
    statement.type === 'generator_function_declaration'
  )
    return statement.childForFieldName('name')?.text === 'await';
  if (statement.type !== 'lexical_declaration' && statement.type !== 'variable_declaration')
    return false;
  for (const item of statement.namedChildren) {
    if (item.type !== 'variable_declarator') continue;
    const pattern = item.childForFieldName('name');
    if (boundNames(pattern).some((name) => name.text === 'await')) return true;
    // In TS a destructured identifier may be a bare error token. The
    // error-free reparse must confirm the binding before we accept it.
    if (
      pattern?.hasError &&
      pattern.descendantsOfType('await').some((token) => token.parent?.isError)
    )
      return true;
  }
  return false;
}

function scriptContext(root: Parser.SyntaxNode, source: string): ScriptContext {
  return {
    directives: source.includes('use strict'),
    declaresAwait: source.includes('await') && root.namedChildren.some(declaresAwait),
  };
}

// Computed method names run in the surrounding context.
function inheritsContext(owner: Parser.SyntaxNode, node: Parser.SyntaxNode) {
  if (!FUNCTION_NODE_TYPES.has(owner.type) && owner.type !== 'generator_function') return true;
  const name = owner.type === 'method_definition' ? owner.childForFieldName('name') : null;
  return name && node.startIndex < name.endIndex;
}

function isArrowParameter(
  owner: Parser.SyntaxNode,
  body: Parser.SyntaxNode | null,
  node: Parser.SyntaxNode,
) {
  return owner.type === 'arrow_function' && body && node.startIndex < body.startIndex;
}

// Computed names and arrow parameters use the surrounding context.
// Field initializers and plain function bodies reset Await.
function awaitContext(node: Parser.SyntaxNode) {
  const inside = (part: Parser.SyntaxNode | null) => part && node.startIndex >= part.startIndex;
  for (let owner = node.parent; owner; owner = owner.parent) {
    if (owner.type === 'class_static_block') return 'reserved';
    if (isField(owner) && inside(owner.childForFieldName('value'))) return 'identifier';
    if (inheritsContext(owner, node)) continue;
    const body = owner.childForFieldName('body');
    if (isArrowParameter(owner, body, node)) continue;
    if (!owner.children.some((child) => child.type === 'async')) return 'identifier';
    return inside(body) ? 'operator' : 'reserved';
  }
  return 'script';
}

// The nearest function supplies Yield, while strict mode is inherited.
// In particular, a plain nested function is not a generator.
function identifierContext(node: Parser.SyntaxNode, context: ScriptContext): boolean {
  if (node.text === 'await') {
    const role = awaitContext(node);
    return role === 'identifier' || (role === 'script' && context.declaresAwait);
  }
  let inFunction = false;
  for (let owner = node.parent; owner; owner = owner.parent) {
    if (owner.type === 'class_body') return false;
    if (inheritsContext(owner, node)) continue;
    const body = owner.childForFieldName('body');
    if (context.directives && strictBody(body)) return false;
    if (inFunction) continue;
    if (owner.children.some((child) => child.type === '*')) return false;
    inFunction = !isArrowParameter(owner, body, node);
  }
  return true;
}

// The JS grammar can read `await (expr).method()` as a call to a
// function named await. Group the complete operand only in an async
// body or at a proven module site. A script can legally bind that name.
function awaitOperandChanges(
  root: Parser.SyntaxNode,
  source: string,
  module: boolean,
  changes: Change[],
) {
  for (const match of source.matchAll(/\bawait(?=\s*(?:\(|\[|\/[*/]))/gu)) {
    const word = root.descendantForIndex(match.index);
    if (word.type !== 'identifier' || word.text !== 'await') continue;
    const role = awaitContext(word);
    if (role !== 'operator' && !(role === 'script' && module)) continue;
    let chain = word;
    for (let parent = word.parent; parent?.startIndex === word.startIndex; parent = parent.parent) {
      if (
        parent.type !== 'call_expression' &&
        parent.type !== 'member_expression' &&
        parent.type !== 'subscript_expression'
      )
        break;
      chain = parent;
    }
    if (chain === word || chain.id === word.parent?.id) continue;
    const at = word.endIndex;
    const end = chain.endIndex;
    changes.push({ at, end: at, token: ' (' }, { at: end, end, token: ')' });
  }
}

function relevantYield(node: Parser.SyntaxNode): boolean {
  const parent = node.parent;
  if (parent?.type !== 'yield_expression' || parent.parent?.hasError) return true;
  // A delegated yield or a standalone bare expression provides neither a
  // call nor a binding. Leave it alone when the source goal is ambiguous.
  if (node.nextSibling?.type === '*') return false;
  return parent.namedChildCount !== 0 || parent.parent?.type !== 'expression_statement';
}

function keywordCandidate(node: Parser.SyntaxNode, strict: boolean, awaitName: boolean) {
  if (node.type === 'yield') return !strict && relevantYield(node);
  return awaitName && (node.parent?.type === 'await_expression' || node.parent?.type === 'ERROR');
}

function scriptKeywords(root: Parser.SyntaxNode, source: string, changes: Change[]) {
  const yieldName = source.includes('yield');
  const awaitName =
    source.includes('await') && (root.hasError || /\bawait\s*(?:\(|\[|\/[*/])/u.test(source));
  // In an ERROR root even a generator body can appear at program scope.
  if ((!yieldName && !awaitName) || root.isError) return;
  const module = hasEsmSyntax(root, source);
  if (awaitName && jsCachedTreeMatchesGrammar(root.tree))
    awaitOperandChanges(root, source, module, changes);
  if (module) return;
  const context = scriptContext(root, source);
  const strict = context.directives && strictBody(root);
  for (const node of root.descendantsOfType(['yield', 'await'])) {
    if (!keywordCandidate(node, strict, awaitName)) continue;
    if (!identifierContext(node, context)) continue;
    changes.push({
      at: node.startIndex,
      end: node.endIndex,
      token: node.type === 'yield' ? escapedYield : escapedAwait,
    });
  }
}

// The for-of lookahead does not apply to an async arrow with a parameter
// named of in a three-clause loop. The grammar can bind async as its name.
function asyncParameter(node: Parser.SyntaxNode, source: string): boolean {
  const arrow = node.parent?.parent;
  if (
    node.parent?.type !== 'ERROR' ||
    arrow?.type !== 'arrow_function' ||
    arrow.parent?.type !== 'for_statement'
  )
    return false;
  const parameter = arrow.childForFieldName('parameter');
  return (
    parameter?.text === 'async' &&
    !/[\n\r\u2028\u2029]/u.test(source.slice(parameter.endIndex, node.startIndex))
  );
}

// The for-await-of head excludes an assignment starting with `let [`.
// Both grammars can read that declaration as a subscript. A trailing comma
// disambiguates the pattern without changing its element positions.
function asyncLoopBindingChanges(operator: Parser.SyntaxNode, changes: Change[]) {
  const loop = operator.parent;
  if (loop?.type !== 'for_in_statement' || loop.childForFieldName('operator')?.id !== operator.id)
    return;
  const left = loop.childForFieldName('left');
  if (
    left?.type !== 'subscript_expression' ||
    left.hasError ||
    left.childForFieldName('object')?.text !== 'let' ||
    !loop.children.some((child) => child.type === 'await')
  )
    return;
  const context = awaitContext(loop);
  if (context === 'identifier' || context === 'reserved') return;
  const at = left.endIndex - 1;
  changes.push({ at, end: at, token: ',' });
}

// Tree-sitter also accepts assignment targets in patterns. A member can
// supply a default or computed key but can never be the declared name.
function isLoopBindingTarget(node: Parser.SyntaxNode | null): boolean {
  if (!node) return false;
  switch (node.type) {
    case 'assignment_pattern':
    case 'object_assignment_pattern':
      return isLoopBindingTarget(node.childForFieldName('left'));
    case 'pair_pattern':
      return isLoopBindingTarget(node.childForFieldName('value'));
    case 'array_pattern':
    case 'object_pattern':
    case 'rest_pattern':
      return node.namedChildren.every(isLoopBindingTarget);
    default:
      return (
        node.isExtra ||
        ['identifier', 'undefined', 'shorthand_property_identifier_pattern'].includes(node.type)
      );
  }
}

function validLoopBinding(root: Parser.SyntaxNode, at: number): boolean {
  const left = root.descendantForIndex(at).parent;
  const loop = left?.parent;
  return (
    left?.type === 'array_pattern' &&
    left.endIndex === at + 1 &&
    loop?.type === 'for_in_statement' &&
    loop.childForFieldName('kind')?.type === 'let' &&
    loop.childForFieldName('left')?.id === left.id &&
    isLoopBindingTarget(left)
  );
}

export function keywordChanges(root: Parser.SyntaxNode, source: string): Change[] {
  const changes: Change[] = [];
  scriptKeywords(root, source, changes);
  const arrow = root.hasError && source.includes('async') && source.includes('=>');
  const loop =
    source.includes('await') &&
    source.includes('let') &&
    source.includes('[') &&
    /\bfor\s*(?:await\b|\/[/*])/u.test(source);
  if (arrow || loop) {
    for (const node of root.descendantsOfType('of')) {
      if (arrow && asyncParameter(node, source))
        changes.push({ at: node.startIndex, end: node.endIndex, token: escapedOf });
      if (loop) asyncLoopBindingChanges(node, changes);
    }
  }
  return changes;
}

export function validKeywordChanges(
  root: Parser.SyntaxNode,
  changes: readonly Change[],
  source: string,
): boolean {
  if (!changes.length) return true;
  const context = scriptContext(root, source);
  return changes.every(({ at, end, token }, index) => {
    if (token === ',') return validLoopBinding(root, at);
    if (token === ')') return changes[index - 1]?.token === ' (';
    if (token === ' (') {
      const word = root.descendantForIndex(at - 1);
      return (
        word.type === 'await' &&
        word.endIndex === at &&
        word.parent?.type === 'await_expression' &&
        word.parent.endIndex === changes[index + 1]?.at
      );
    }
    const node = root.descendantForIndex(at);
    if (node.startIndex !== at || node.endIndex !== end) return false;
    if (token === escapedOf)
      return (
        node.parent?.type === 'arrow_function' &&
        node.parent.firstChild?.type === 'async' &&
        node.parent.childForFieldName('parameter')?.id === node.id
      );
    return (
      (node.type === 'identifier' || node.type === 'statement_identifier') &&
      identifierContext(node, context)
    );
  });
}
