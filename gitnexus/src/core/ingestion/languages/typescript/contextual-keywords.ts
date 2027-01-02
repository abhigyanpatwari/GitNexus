import type Parser from 'tree-sitter';
import { hasEsmSyntax } from '../../ts-js-export-marker.js';
import { FUNCTION_NODE_TYPES } from '../../utils/ast-helpers.js';
import { jsCachedTreeMatchesGrammar } from '../javascript/grammar.js';
import { isField } from './class-field-asi.js';
import { importKeywordChanges, validateImportKeyword } from './import-decomposer.js';
import { afterTrivia, isModuleBinding } from './identifiers.js';
import { boundNames } from './write-paths.js';
import { strictBody } from './script-scope.js';
import type { Change } from './syntax-recovery.js';

const escapedYield = String.raw`\u0079ield`;
const escapedAwait = String.raw`\u0061wait`;
const escapedOf = String.raw`\u006ff`;

const escapedAbstract = String.raw`\u0061bstract`;
const escapedAccessor = String.raw`\u0061ccessor`;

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

function scriptContext(
  root: Parser.SyntaxNode,
  source: string,
  recoverArrows = false,
): ScriptContext {
  // A broken arrow head can hide both a parameter named await and its
  // uses. Validation rechecks the recovered tree without this assumption.
  const brokenArrow =
    recoverArrows &&
    root.hasError &&
    source.includes('=>') &&
    root.descendantsOfType('=>').some((op) => op.parent?.isError);
  return {
    directives: source.includes('use strict'),
    declaresAwait:
      brokenArrow || (source.includes('await') && root.namedChildren.some(declaresAwait)),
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

function functionAwaitRole(owner: Parser.SyntaxNode, node: Parser.SyntaxNode) {
  const body = owner.childForFieldName('body');
  if (isArrowParameter(owner, body, node))
    return owner.firstChild?.type === 'async' ? 'reserved' : 'parameter';
  if (!owner.children.some((child) => child.type === 'async')) return 'identifier';
  return body && node.startIndex >= body.startIndex ? 'operator' : 'reserved';
}

// Computed names and arrow parameters use the surrounding context.
// Field initializers and plain function bodies reset Await.
export function awaitContext(node: Parser.SyntaxNode) {
  let arrowParameter = false;
  const inside = (part: Parser.SyntaxNode | null) => part && node.startIndex >= part.startIndex;
  for (let owner = node.parent; owner; owner = owner.parent) {
    if (owner.type === 'class_static_block') return 'reserved';
    if (isField(owner) && inside(owner.childForFieldName('value'))) return 'identifier';
    if (inheritsContext(owner, node)) continue;
    const role = functionAwaitRole(owner, node);
    if (role !== 'parameter') return role;
    // At script scope a plain arrow can introduce the name itself.
    arrowParameter = true;
  }
  return arrowParameter ? 'identifier' : 'script';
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

// Reparse a displaced type name as an identifier. The recovery pass
// restores the written spelling and range before checking its role.
const typeNameToken = '_';

function keywordToken(node: Parser.SyntaxNode, context: ScriptContext | undefined) {
  if (context && identifierContext(node, context))
    return node.type === 'yield' ? escapedYield : escapedAwait;
  if (node.type !== 'await') return;
  // A following declaration can make the class body the operand of await.
  const base = node.parent?.type === 'await_expression' ? node.parent : node;
  let previous = base.previousSibling;
  while (previous?.type === 'comment') previous = previous.previousSibling;
  if (previous?.type === 'extends') return typeNameToken;
}

function scriptKeywords(root: Parser.SyntaxNode, source: string, changes: Change[]) {
  const yieldName = source.includes('yield');
  // A bound await can be the left operand of a binary + or - even when
  // the native grammar accepts the right operand as a unary expression.
  const awaitName =
    source.includes('await') && (root.hasError || /\bawait\s*(?:\(|\[|[+-]|\/[*/])/u.test(source));
  // In an ERROR root even a generator body can appear at program scope.
  if ((!yieldName && !awaitName) || root.isError) return;
  const module = hasEsmSyntax(root, source);
  if (awaitName && jsCachedTreeMatchesGrammar(root.tree))
    awaitOperandChanges(root, source, module, changes);
  if (module && !root.hasError) return;
  const context = module ? undefined : scriptContext(root, source, awaitName);
  const strict = !!context?.directives && strictBody(root);
  for (const node of root.descendantsOfType(['yield', 'await'])) {
    if (!keywordCandidate(node, strict, awaitName)) continue;
    const token = keywordToken(node, context);
    if (token) changes.push({ at: node.startIndex, end: node.endIndex, token });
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

// A line terminator, including one inside a comment, separates an identifier
// from a following declaration. An async function can also have been read as
// the initializer at the end of the preceding statement.
const declarationHeads = new Set([
  'abstract_class_declaration',
  'ambient_declaration',
  'interface_declaration',
  'internal_module',
  'module',
  'type_alias_declaration',
]);

function afterKeyword(word: Parser.SyntaxNode) {
  let next = word.nextSibling;
  while (next?.type === 'comment') next = next.nextSibling;
  return next;
}

function separatedDeclaration(word: Parser.SyntaxNode, source: string) {
  const owner = word.parent;
  if (!owner || owner.startIndex !== word.startIndex) return false;
  const next = afterKeyword(word);
  if (!next || !/[\r\n\u2028\u2029]/u.test(source.slice(word.endIndex, next.startIndex)))
    return false;
  // After insertion this must be a declaration, which requires a name.
  if (word.type === 'async') return next.type === 'function' && !!owner.childForFieldName('name');
  return declarationHeads.has(owner.type);
}

// Some grammars already split the function but keep the inline comment
// on the expression. Place its ASI boundary immediately after the name.
function separatedAsync(word: Parser.SyntaxNode, source: string): boolean {
  const owner = word.parent;
  if (
    word.type !== 'identifier' ||
    word.text !== 'async' ||
    owner?.type !== 'expression_statement' ||
    owner.lastChild?.type !== 'comment'
  )
    return false;
  const next = afterKeyword(owner);
  return (
    (next?.type === 'function_declaration' || next?.type === 'generator_function_declaration') &&
    /[\r\n\u2028\u2029]/u.test(source.slice(word.endIndex, next.startIndex))
  );
}

// A space already marks an exported assignment in the import projection.
const bindingGap = '\t';

// A lexical declaration permits a line break before the binding. The
// grammar may end an expression named let at that break instead. Preserve
// comments individually so their original ranges survive the projection.
function joinLetTrivia(
  root: Parser.SyntaxNode,
  source: string,
  from: number,
  to: number,
  changes: Change[],
) {
  for (let at = from; at < to; ) {
    if (source[at] === '/') {
      const comment = root.descendantForIndex(at);
      if (source[at + 1] === '/') changes.push({ at, end: comment.endIndex, token: '/**/' });
      at = comment.endIndex;
      continue;
    }
    const start = at;
    while (at < to && source[at] !== '/') at++;
    if (/[\r\n\u2028\u2029]/u.test(source.slice(start, at)))
      changes.push({ at: start, end: at, token: bindingGap });
  }
}

const bindingToken = '__';

function splitLexicalBinding(head: Parser.SyntaxNode, name: string): boolean {
  if (name !== '{' && !isModuleBinding(name)) return false;
  const statement = head.parent;
  if (statement?.type !== 'expression_statement') return false;
  const container = statement.parent?.type;
  return (
    container === 'program' ||
    container === 'statement_block' ||
    container === 'switch_case' ||
    container === 'switch_default'
  );
}

// The typed grammars can take these bindings for type assertions or a
// loop operator. Only project a broken declaration. A valid assertion
// on a value named let must stay an assertion.
function ambiguousLetName(name: string, head: Parser.SyntaxNode, split: boolean) {
  return (
    (name === 'as' || name === 'satisfies' || name === 'of') && (split || head.parent?.hasError)
  );
}

// A bare statement body cannot contain a lexical declaration. In sloppy
// script code the line break can instead terminate an expression named let.
function singleStatementLet(head: Parser.SyntaxNode, root: Parser.SyntaxNode, source: string) {
  const statement = head.parent;
  if (head.type !== 'let' || statement?.type !== 'lexical_declaration') return false;
  const owner = statement.parent;
  if (
    owner?.type !== 'if_statement' &&
    owner?.type !== 'else_clause' &&
    owner?.type !== 'labeled_statement' &&
    owner?.childForFieldName('body')?.id !== statement.id
  )
    return false;
  if (hasEsmSyntax(root, source) || strictBody(root)) return false;
  for (let node = owner; node; node = node.parent) {
    if (node.type === 'class_body' || (node.type === 'statement_block' && strictBody(node)))
      return false;
  }
  return true;
}

function letBindingChanges(root: Parser.SyntaxNode, source: string, changes: Change[]) {
  if (!source.includes('let')) return;
  const typed = !jsCachedTreeMatchesGrammar(root.tree);
  for (const { index } of source.matchAll(/\blet(?=\s|\/[*/])/gu))
    separateLetBinding(root, source, index, typed, changes);
}

function separateLetBinding(
  root: Parser.SyntaxNode,
  source: string,
  index: number,
  typed: boolean,
  changes: Change[],
) {
  const at = afterTrivia(root, source, index + 3);
  const separated = /[\r\n\u2028\u2029]/u.test(source.slice(index + 3, at));
  if (!separated && !root.hasError) return;
  const head = root.descendantForIndex(index);
  if (head.startIndex !== index || head.endIndex !== index + 3) return;
  const word = root.descendantForIndex(at);
  if (word.startIndex !== at) return;
  if (separated && word.type === 'identifier' && singleStatementLet(head, root, source)) {
    changes.push({ at: index, end: head.endIndex, token: String.raw`l\u0065t;` });
    return;
  }
  if (head.type !== 'identifier') return;
  const name = word.text;
  const split = separated && splitLexicalBinding(head, name);
  if (split) joinLetTrivia(root, source, head.endIndex, at, changes);
  if (typed && ambiguousLetName(name, head, split))
    changes.push({ at, end: word.endIndex, token: bindingToken });
}

function validLetBinding(node: Parser.SyntaxNode) {
  const parent = node.parent;
  if (node.type !== 'identifier' || !parent) return false;
  if (parent.type === 'for_in_statement')
    return (
      parent.childForFieldName('left')?.id === node.id &&
      parent.childForFieldName('kind')?.type === 'let'
    );
  return (
    parent.type === 'variable_declarator' &&
    parent.childForFieldName('name')?.id === node.id &&
    parent.parent?.firstChild?.type === 'let'
  );
}

function declarationKeywordChanges(root: Parser.SyntaxNode, source: string, changes: Change[]) {
  const candidates =
    /\b(?:abstract|async|declare|interface|module|namespace|type)\b(?=[^\S\r\n\u2028\u2029]*(?:[\r\n\u2028\u2029]|\/[*/]))/gu;
  for (const { index: at, 0: name } of source.matchAll(candidates)) {
    const word = root.descendantForIndex(at);
    if (word.startIndex !== at) continue;
    if (word.type === name ? !separatedDeclaration(word, source) : !separatedAsync(word, source))
      continue;
    const escaped = String.raw`\u00${name.codePointAt(0)?.toString(16)}${name.slice(1)}`;
    changes.push({ at, end: word.endIndex, token: escaped + ';' });
  }
  if (!source.includes('abstract') && !source.includes('accessor')) return;
  for (const word of root.descendantsOfType(['abstract', 'accessor'])) {
    const name = word.type === 'abstract' ? escapedAbstract : escapedAccessor;
    const token = memberNameChange(word, name, source);
    if (token) changes.push({ at: word.startIndex, end: word.endIndex, token });
  }
}

// A line break separates a field named abstract or accessor from the next
// member. An error at the name also occurs when a modifier consumed the key.
function memberNameChange(word: Parser.SyntaxNode, name: string, source: string) {
  const owner = word.parent;
  if (owner?.isError) {
    // A misparsed method can also leave this.abstract inside that error.
    if (word.previousSibling?.type !== '.') return name;
    return;
  }
  if (owner?.type !== 'public_field_definition' && owner?.type !== 'abstract_method_signature')
    return;
  const next = afterKeyword(word);
  if (owner.childForFieldName('name')?.isMissing || next?.isError) return name;
  if (next && /[\r\n\u2028\u2029]/u.test(source.slice(word.endIndex, next.startIndex)))
    return name + ';';
}

// A primitive spelling can start a qualified type or name the only
// parameter of a function type. Never turn a reserved word into a name.
function typeNameChanges(root: Parser.SyntaxNode, source: string, changes: Change[]) {
  const add = (name: Parser.SyntaxNode) =>
    changes.push({ at: name.startIndex, end: name.endIndex, token: typeNameToken });
  for (const word of root.descendantsOfType(['predefined_type', 'literal_type'])) {
    const group = word.parent;
    const arrow =
      group?.type === 'parenthesized_type' ? afterTrivia(root, source, group.endIndex) : -1;
    const parameter = arrow >= 0 && source.startsWith('=>', arrow);
    if (!parameter && source[afterTrivia(root, source, word.endIndex)] !== '.') continue;
    if (!isModuleBinding(word.text)) continue;
    add(word);
    if (!parameter) continue;
    // The displaced arrow can give a qualified return type a value receiver.
    const name = root.descendantForIndex(afterTrivia(root, source, arrow + 2));
    if (name?.parent?.type === 'member_expression' && isModuleBinding(name.text)) add(name);
  }
}

function validTypeName(node: Parser.SyntaxNode) {
  if (node.type !== 'identifier') return false;
  const parent = node.parent;
  if (node.text === 'await') {
    const declaration = parent?.parent?.parent?.parent;
    return (
      parent?.type === 'extends_clause' &&
      parent.childForFieldName('value')?.id === node.id &&
      declaration?.type === 'ambient_declaration' &&
      declaration.parent?.type === 'program'
    );
  }
  if (parent?.type === 'required_parameter')
    return (
      parent.childForFieldName('pattern')?.id === node.id &&
      parent.parent?.parent?.type === 'function_type'
    );
  let head = node;
  while (head.parent?.type === 'nested_identifier' && head.parent.firstNamedChild?.id === head.id)
    head = head.parent;
  return (
    head.parent?.type === 'nested_type_identifier' &&
    head.parent.childForFieldName('module')?.id === head.id
  );
}

export function keywordChanges(root: Parser.SyntaxNode, source: string): Change[] {
  const changes: Change[] = [];
  importKeywordChanges(root, source, changes);
  scriptKeywords(root, source, changes);
  declarationKeywordChanges(root, source, changes);
  letBindingChanges(root, source, changes);
  if (root.hasError && !jsCachedTreeMatchesGrammar(root.tree))
    typeNameChanges(root, source, changes);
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

function validSeparatedKeyword(node: Parser.SyntaxNode, token: string) {
  if (
    (token === escapedAbstract + ';' || token === escapedAccessor + ';') &&
    node.type === 'property_identifier'
  )
    return (
      node.parent?.type === 'public_field_definition' && node.parent.endIndex === node.endIndex
    );
  return (
    node.type === 'identifier' &&
    (node.text === 'async' ||
      (node.parent?.type === 'expression_statement' && node.parent.endIndex === node.endIndex))
  );
}

function validAwaitOperand(root: Parser.SyntaxNode, at: number, end?: number) {
  const word = root.descendantForIndex(at - 1);
  return (
    word.type === 'await' &&
    word.endIndex === at &&
    word.parent?.type === 'await_expression' &&
    word.parent.endIndex === end
  );
}

// A grammar may parse a reserved word as a parameter but require recovery
// for its uses. Check the binding in the enclosing context as well.
function validArrowBindings(root: Parser.SyntaxNode, context: ScriptContext) {
  for (const arrow of root.descendantsOfType('arrow_function')) {
    const head = arrow.childForFieldName('parameter') ?? arrow.childForFieldName('parameters');
    for (const name of boundNames(head)) {
      if ((name.text === 'yield' || name.text === 'await') && !identifierContext(name, context))
        return false;
    }
  }
  return true;
}

export function validKeywordChanges(
  root: Parser.SyntaxNode,
  changes: readonly Change[],
  source: string,
): boolean {
  if (!changes.length) return true;
  const context = scriptContext(root, source);
  if (
    changes.some(({ token }) => token === escapedYield || token === escapedAwait) &&
    !validArrowBindings(root, context)
  )
    return false;
  return changes.every(({ at, end, token }, index) => {
    const imported = validateImportKeyword(root, source, changes[index]);
    if (imported !== undefined) return imported;
    if (token === bindingGap) return root.descendantForIndex(at).type === 'lexical_declaration';
    if (token === ',') return validLoopBinding(root, at);
    if (token === ')') return changes[index - 1]?.token === ' (';
    if (token === ' (') return validAwaitOperand(root, at, changes[index + 1]?.at);
    const node = root.descendantForIndex(at);
    if (node.startIndex !== at || node.endIndex !== end) return false;
    if (token === '/**/') return node.type === 'comment';
    if (token === bindingToken) return validLetBinding(node);
    if (token === typeNameToken) return validTypeName(node);
    if (token === escapedAbstract || token === escapedAccessor)
      return (
        node.type === 'property_identifier' &&
        node.parent?.childForFieldName('name')?.id === node.id
      );
    if (token.endsWith(';')) return validSeparatedKeyword(node, token);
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
