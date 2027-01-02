import { outerParenthesizedExpression, type SyntaxNode } from '../../utils/ast-helpers.js';
import {
  canonicalTypeScriptName,
  constAssertionOperand,
  literalMethodName,
  methodPropertyName,
  numericLiteralValue,
  qualifiedHeritageName,
  signedNumericLiteral,
  unwrapLiteral,
  unwrappedType,
  wellKnownSymbolMethodName,
} from './identifiers.js';
import { isDirectEval } from './script-scope.js';
import { hasMethodModifier } from './callable-fields.js';
import { MAX_TESTS_PER_RECEIVER } from './receiver-guards.js';

const SIMPLE_PROPERTY_KEYS = new Set(['identifier', 'number', 'string']);
export const CONSTANT_ARGUMENTS: ReadonlySet<string> = new Set([
  'identifier',
  'number',
  'string',
  'true',
  'false',
  'null',
  'comment',
]);
const PRIMITIVE_RESULTS = new Set(['boolean', 'number', 'symbol', 'bigint', 'object']);
const DECLARATION_NAMES = new Set(['identifier', 'type_identifier']);

interface ValueFact {
  readonly value?: string;
  readonly result?: string;
  readonly instance?: string;
  readonly numeric?: number;
  readonly symbolKey?: string;
  readonly stringLiteral?: SyntaxNode;
  readonly captured?: number | 'number';
  readonly declaredAt?: number;
}
export interface TsIndexValueFacts {
  declarations?: Map<string, ValueFact | undefined>;
}

function constantValue(node: SyntaxNode | null): string | undefined {
  switch (node?.type) {
    case 'true':
    case 'false':
      return 'boolean';
    case 'number':
      return node.text.endsWith('n') ? 'bigint' : 'number';
    case 'object':
    case 'array':
    case 'arrow_function':
    case 'function_expression':
      return 'object';
    case 'call_expression': {
      const fn = node.childForFieldName('function');
      if (fn?.type === 'identifier' && fn.text === 'Symbol') return '<global>.symbol';
    }
  }
}

function functionResult(decl: SyntaxNode): string | undefined {
  const annotation = decl.childForFieldName('return_type')?.lastNamedChild?.text;
  if (annotation) return PRIMITIVE_RESULTS.has(annotation) ? annotation : undefined;
  if (decl.children.some((node) => node.type === 'async')) return;
  const statements = decl.childForFieldName('body')?.namedChildren.filter((node) => !node.isExtra);
  if (statements?.length === 1 && statements[0].type === 'return_statement')
    return constantValue(statements[0].firstNamedChild);
}

function addDeclaration(
  out: Map<string, ValueFact | undefined>,
  id: SyntaxNode | null,
  fact?: ValueFact,
): void {
  if (!id || !DECLARATION_NAMES.has(id.type)) return;
  const name = canonicalTypeScriptName(id.text);
  out.set(name, out.has(name) ? undefined : fact);
}

/** Expand each alias once. A name on the stack closes its definition, so
 * a recursive reference remains unknown instead of becoming a partial union. */
export function* indexTypeParts(type: SyntaxNode, aliases?: ReadonlyMap<string, SyntaxNode>) {
  const pending: (SyntaxNode | string)[] = [type];
  let expanded: Map<string, boolean> | undefined;
  for (let part = pending.pop(); part; part = pending.pop()) {
    if (typeof part === 'string') {
      expanded?.set(part, true);
    } else if (part.type === 'union_type' || part.type === 'parenthesized_type') {
      pending.push(...part.namedChildren);
    } else if (aliases && part.type === 'type_identifier') {
      const name = canonicalTypeScriptName(part.text);
      if (expanded?.get(name)) continue;
      const target = aliases.get(name);
      if (!target || expanded?.has(name)) {
        yield part;
        continue;
      }
      expanded ??= new Map();
      expanded.set(name, false);
      pending.push(name, target);
    } else if (!part.isExtra) yield part;
  }
}

function widenedNumericOperand(node: SyntaxNode) {
  while (node.type === 'unary_expression') {
    const operator = node.childForFieldName('operator')?.text;
    if (operator !== '+' && operator !== '-') return;
    const operand = unwrapLiteral(node.childForFieldName('argument'));
    if (!operand) return;
    node = operand;
  }
  if (node.type === 'number') return node.text;
}

// TypeScript retains a sign applied directly to a literal, even in (+0).
// A grouped operand (+(0)) or a second sign widens the entire key to number.
export function numericIndexLiteral(node: SyntaxNode | null | undefined) {
  if (!node) return;
  const spelling = node.type === 'number' ? node.text : signedNumericLiteral(node);
  if (spelling !== undefined) return numericLiteralValue(spelling);
  if (node.type !== 'unary_expression') return;
  const widened = widenedNumericOperand(node);
  if (widened === undefined) return;
  const value = numericLiteralValue(widened);
  return typeof value === 'number' ? 'number' : value;
}

// A computed class field sees the initializer immediately. A function that
// captures the same key can instead see its declared domain, including a
// number alias. A union of distinct keys supplies no unique member.
function numericKeyDomain(
  initial: number | 'number',
  annotation: SyntaxNode | null,
  aliases: ReadonlyMap<string, SyntaxNode>,
): number | 'number' | undefined {
  if (!annotation) return initial;
  const type = unwrappedType(annotation.lastNamedChild);
  if (!type) return;
  let broad = false;
  let exact = true;
  for (const part of indexTypeParts(type, aliases)) {
    if (part.type === 'predefined_type' && part.text === 'number') broad = true;
    else if (part.type === 'literal_type') {
      const literal = numericIndexLiteral(part.firstNamedChild);
      if (typeof literal !== 'number') return;
      exact &&= literal === initial;
    } else return;
  }
  if (broad) return 'number';
  if (exact) return initial;
}

/** Preserve the operand's literal value through grouping, const assertions and satisfies. */
export function indexInitializer(value: SyntaxNode | null) {
  let exact = false;
  for (let node = unwrapLiteral(value); node; ) {
    const asserted = constAssertionOperand(node);
    if (asserted) exact = true;
    else if (node.type !== 'satisfies_expression') return { node, exact };
    node = unwrapLiteral(asserted ?? node.firstNamedChild);
  }
}

// A bare const initialized from Symbol.iterator widens to symbol. A matching
// typeof annotation retains the exact well-known symbol in TypeScript.
export function symbolKeyOf(item: SyntaxNode, value: SyntaxNode | null) {
  if (value?.type === 'parenthesized_expression') value = unwrapLiteral(value);
  if (value?.type !== 'member_expression' && value?.type !== 'subscript_expression') return;
  const annotation = item.childForFieldName('type')?.lastNamedChild;
  if (annotation?.type !== 'type_query') return;
  const declared = wellKnownSymbolMethodName(annotation.lastNamedChild);
  if (declared && declared === wellKnownSymbolMethodName(value, 'typed-initializer'))
    return declared;
}

// Keep the original literal for immutable aliases only. A type annotation
// can widen the key observed in a closure, even with a literal initializer.
function constantIndexText(
  item: SyntaxNode,
  node: SyntaxNode | undefined,
  values: ReadonlyMap<string, ValueFact | undefined>,
) {
  if (!node) return;
  const value =
    node.type === 'identifier'
      ? values.get(canonicalTypeScriptName(node.text))?.stringLiteral
      : node;
  if (value?.type !== 'string' && value?.type !== 'template_string') return;
  const declared = item.childForFieldName('type')?.lastNamedChild;
  if (!declared) return value;
  if (
    declared.type === 'literal_type' &&
    literalMethodName(declared.firstNamedChild) === literalMethodName(value)
  )
    return value;
}

function addLexicalValues(
  decl: SyntaxNode,
  out: Map<string, ValueFact | undefined>,
  aliases: ReadonlyMap<string, SyntaxNode>,
): void {
  const immutable = decl.firstChild?.type === 'const';
  for (const item of decl.namedChildren) {
    const initializer = immutable ? item.childForFieldName('value') : null;
    const initial = indexInitializer(initializer)?.node;
    const numeric = numericIndexLiteral(initial);
    const id = item.childForFieldName('name');
    if (typeof numeric === 'number') {
      addDeclaration(out, id, {
        numeric,
        declaredAt: item.startIndex,
        captured: numericKeyDomain(numeric, item.childForFieldName('type'), aliases),
      });
    } else if (numeric === 'number') {
      const captured = numericKeyDomain(numeric, item.childForFieldName('type'), aliases);
      addDeclaration(out, id, { value: captured === 'number' ? captured : undefined });
    } else {
      const symbolKey = symbolKeyOf(item, initializer);
      addDeclaration(
        out,
        id,
        symbolKey
          ? { symbolKey, declaredAt: item.startIndex }
          : {
              value: constantValue(initializer),
              stringLiteral: constantIndexText(item, initial, out),
              declaredAt: item.startIndex,
            },
      );
    }
  }
}

// A tree has one program. Block-local constants belong only to that block.
const moduleValues = new WeakMap<
  SyntaxNode['tree'] | SyntaxNode,
  Map<string, ValueFact | undefined>
>();
function topLevelValues(root: SyntaxNode): Map<string, ValueFact | undefined> {
  const scope = root.type === 'program' ? root.tree : root;
  const previous = moduleValues.get(scope);
  if (previous) return previous;
  const out = new Map<string, ValueFact | undefined>();
  const aliases = new Map<string, SyntaxNode>();
  const lexical: SyntaxNode[] = [];
  for (const statement of root.namedChildren) {
    const decl = statement.childForFieldName('declaration') ?? statement;
    const id = decl.childForFieldName('name');
    switch (decl.type) {
      case 'class_declaration':
        addDeclaration(out, id, { value: 'object', instance: 'object' });
        break;
      case 'function_declaration':
        addDeclaration(out, id, { value: 'object', result: functionResult(decl) });
        break;
      case 'type_alias_declaration': {
        const value = decl.childForFieldName('value');
        if (id && value && !decl.childForFieldName('type_parameters'))
          aliases.set(canonicalTypeScriptName(id.text), value);
        break;
      }
      case 'lexical_declaration':
        lexical.push(decl);
        break;
      case 'function_signature':
      case 'ambient_declaration':
        addDeclaration(out, id ?? decl.lastNamedChild?.childForFieldName('name'));
    }
  }
  // Type aliases can follow the variable that uses them.
  for (const decl of lexical) addLexicalValues(decl, out, aliases);
  moduleValues.set(scope, out);
  return out;
}

/** Only erased declarations can use a later const. Runtime keys are
 * evaluated in their declaration's enclosing scope. */
function lexicalKeyFact(id: SyntaxNode, owner: SyntaxNode, erased = false) {
  const declaration = owner.type === 'variable_declarator' ? owner.parent : owner;
  if (!declaration) return;
  const statement =
    declaration.parent?.type === 'export_statement' ? declaration.parent : declaration;
  const root = statement.parent;
  if (root?.type !== 'program' && root?.type !== 'statement_block') return;
  const fact = topLevelValues(root).get(canonicalTypeScriptName(id.text));
  if (fact?.declaredAt !== undefined && (erased || fact.declaredAt < owner.startIndex)) return fact;
}

// Object member names are evaluated once. A mutable binding immediately
// before a data-only initializer has its original value at that point.
function adjacentKey(
  id: SyntaxNode,
  literal: SyntaxNode,
  declaration: SyntaxNode,
): ValueFact | undefined {
  let previous = declaration.previousNamedSibling;
  while (previous?.isExtra) previous = previous.previousNamedSibling;
  const binding = previous?.namedChildCount === 1 ? previous.firstNamedChild : null;
  if (binding?.type !== 'variable_declarator') return;
  const name = binding.childForFieldName('name');
  if (
    name?.type !== 'identifier' ||
    canonicalTypeScriptName(name.text) !== canonicalTypeScriptName(id.text)
  )
    return;
  const value = indexInitializer(binding.childForFieldName('value'))?.node;
  if (!value) return;
  for (const field of literal.namedChildren) {
    if (field.endIndex > id.startIndex) break;
    if (field.isExtra || field.type === 'shorthand_property_identifier') continue;
    if (
      field.childForFieldName('key')?.type !== 'property_identifier' ||
      field.childForFieldName('value')?.type !== 'identifier'
    )
      return;
  }
  if (value.type === 'string' || value.type === 'template_string') return { stringLiteral: value };
  const numeric = numericIndexLiteral(value);
  if (typeof numeric === 'number') return { numeric };
}

// A literal's name is evaluated when its variable is initialized. To cross
// one block or function, exclude local declarations and parameter shadows.
function literalKeyFact(id: SyntaxNode, literal: SyntaxNode) {
  const owner = outerParenthesizedExpression(literal).parent;
  if (owner?.type !== 'variable_declarator') return;
  const local = lexicalKeyFact(id, owner);
  const declaration = owner.parent;
  if (
    declaration?.namedChildCount !== 1 ||
    local?.stringLiteral ||
    local?.symbolKey ||
    local?.numeric !== undefined
  )
    return local;
  if (owner.childForFieldName('name')?.type !== 'identifier') return;
  const block = declaration.parent;
  if (block?.type !== 'statement_block') return;
  const initial = adjacentKey(id, literal, declaration);
  if (initial || local) return initial;
  const name = canonicalTypeScriptName(id.text);
  if (!outerAccess(declaration, block, name, {})) return;
  const parent = block.parent;
  if (parent?.type === 'statement_block') return lexicalKeyFact(id, block);
  if (parent?.type === 'function_declaration' && !hasParameter(parent, name))
    return lexicalKeyFact(id, parent);
}

function classKeyFact(key: SyntaxNode, includeInterfaces = false) {
  const id = unwrapLiteral(key);
  if (id?.type !== 'identifier') return;
  const owner = key.parent?.parent?.parent;
  if (!owner) return;
  const erased =
    includeInterfaces &&
    (owner.type === 'interface_declaration' || owner.type === 'type_alias_declaration');
  if (!erased && owner.type !== 'class_declaration' && owner.type !== 'abstract_class_declaration')
    return;
  return lexicalKeyFact(id, owner, erased);
}

export function declaredClassKey(key: SyntaxNode): string | undefined {
  const numeric = classKeyFact(key)?.numeric;
  if (numeric !== undefined) return String(numeric);
}

// Only literal value flow needs a computed pair's evaluated name. Without a
// named graph property, publishing it as a declaration can hide a later key.
export function declaredSymbolKey(key: SyntaxNode | null, includePairs = false) {
  if (key?.type !== 'computed_property_name') return;
  const member = key.parent;
  if (
    member?.type !== 'method_definition' &&
    member?.type !== 'method_signature' &&
    member?.type !== 'abstract_method_signature' &&
    !(includePairs && member?.type === 'pair')
  )
    return;
  // Calling an accessor's value does not invoke the accessor as a method.
  if (hasMethodModifier(member, 'get') || hasMethodModifier(member, 'set')) return;
  // Keep the alias at its source span and use the resolved property key for dispatch.
  const literal = member.parent;
  const id = unwrapLiteral(key);
  const fact =
    literal?.type === 'object' && id?.type === 'identifier'
      ? literalKeyFact(id, literal)
      : classKeyFact(key, true);
  if (fact?.stringLiteral) {
    // TypeScript requires the binding itself at the declaration. A grouped
    // expression can still supply a key at a call site.
    if (literal?.type !== 'object' && id?.parent?.id !== key.id) return;
    return methodPropertyName(fact.stringLiteral);
  }
  if (fact?.numeric !== undefined) return String(fact.numeric);
  return fact?.symbolKey;
}

const LEADING_PATH = new Set([
  'member_expression',
  'call_expression',
  'subscript_expression',
  'parenthesized_expression',
  'expression_statement',
  'return_statement',
]);

export function simpleReceiver(node: SyntaxNode | null): boolean {
  while (node && node.type !== 'identifier' && node.type !== 'this') {
    if (node.type === 'call_expression') {
      // Reading a name or literal cannot assign or narrow the following index key.
      const args = node.childForFieldName('arguments');
      if (
        isDirectEval(node) ||
        args?.namedChildren.some((argument) => !CONSTANT_ARGUMENTS.has(argument.type))
      )
        return false;
      node = node.childForFieldName('function');
      continue;
    }
    if (node.type === 'subscript_expression') {
      const key = node.childForFieldName('index');
      if (!key || !SIMPLE_PROPERTY_KEYS.has(key.type)) return false;
    } else if (node.type !== 'member_expression') return false;
    node = node.childForFieldName('object');
  }
  return node !== null;
}

// A bare test of another identifier cannot write or narrow the selected key.
export function simpleIndexBranch(node: SyntaxNode, except: string) {
  if (node.type !== 'if_statement' || node.childForFieldName('alternative')) return;
  const test = unwrapLiteral(node.childForFieldName('condition'));
  const id =
    test?.type === 'unary_expression' && test.childForFieldName('operator')?.text === '!'
      ? test.childForFieldName('argument')
      : test;
  if (id?.type === 'identifier' && canonicalTypeScriptName(id.text) !== except)
    return node.childForFieldName('consequence');
}

function safeSibling(statement: SyntaxNode, name: string): boolean {
  if (statement.isExtra) return true;
  const branch = simpleIndexBranch(statement, name);
  if (branch?.type === 'return_statement' && !branch.namedChildCount) return true;
  if (statement.type !== 'lexical_declaration' || statement.firstChild?.type !== 'const')
    return false;
  return statement.namedChildren.every((decl) => {
    const id = decl.childForFieldName('name'),
      value = decl.childForFieldName('value');
    return (
      id?.type === 'identifier' &&
      canonicalTypeScriptName(id.text) !== name &&
      (value?.type === 'identifier' ||
        value?.type === 'string' ||
        constantValue(value) !== undefined)
    );
  });
}

function hasParameter(fn: SyntaxNode, name: string): boolean {
  const single = fn.childForFieldName('parameter');
  if (single?.type === 'identifier' && canonicalTypeScriptName(single.text) === name) return true;
  const parameters = fn.childForFieldName('parameters');
  return (
    parameters
      ?.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern'])
      .some((id) => canonicalTypeScriptName(id.text) === name) === true
  );
}

// Calling a function with a const cannot rebind it, but an assertion
// signature may narrow its key. Resolve the callee after linking imports.
export const INDEX_PREDICATE = '<predicate>:';
type KeyCall = { end: number; callee?: string; argument: number };
type ModuleAccess = { calls?: readonly KeyCall[]; nested?: boolean };
type ModuleBlock = { shadows: SyntaxNode[]; calls?: Map<string, KeyCall[]> };

function recordKeyCalls(block: ModuleBlock, call: SyntaxNode) {
  const fn = call.childForFieldName('function');
  const args = call.childForFieldName('arguments');
  if (!fn || !args) return;
  const callee =
    fn.type === 'identifier' ? canonicalTypeScriptName(fn.text) : qualifiedHeritageName(fn);
  let argument = 0;
  for (const node of args.namedChildren) {
    if (node.isExtra) continue;
    if (node.type === 'identifier') {
      const name = canonicalTypeScriptName(node.text);
      const calls = (block.calls ??= new Map<string, KeyCall[]>());
      const entries = calls.get(name) ?? [];
      if (entries.length <= MAX_TESTS_PER_RECEIVER)
        entries.push({ end: call.endIndex, callee, argument });
      calls.set(name, entries);
    }
    argument++;
  }
}

function guardedNumber({ calls }: ModuleAccess, at: number): ValueFact | undefined {
  if (!calls) return { value: 'number' };
  const tests: string[] = [];
  for (const { end, callee, argument } of calls) {
    if (end > at) break;
    if (!callee || tests.length >= MAX_TESTS_PER_RECEIVER) return;
    tests.push(argument + ':' + callee);
  }
  return { value: tests.length ? INDEX_PREDICATE + tests.join(',') : 'number' };
}

// Inspect each block once. Mutable parameters still require a call-free path.
const moduleStatements = new WeakMap<SyntaxNode, ModuleBlock>();
function possibleShadows(block: SyntaxNode) {
  const prior = moduleStatements.get(block);
  if (prior) return prior;
  const summary: ModuleBlock = { shadows: [] };
  for (const statement of block.namedChildren) {
    if (statement.type === 'expression_statement' || statement.type === 'return_statement') {
      let expression = statement.firstNamedChild;
      while (expression?.isExtra) expression = expression.nextNamedSibling;
      if (simpleReceiver(expression)) {
        if (statement.type === 'expression_statement' && expression?.type === 'call_expression')
          recordKeyCalls(summary, expression);
        continue;
      }
    }
    summary.shadows.push(statement);
  }
  moduleStatements.set(block, summary);
  return summary;
}

// Outer statements run first. Keep one overflow witness so guardedNumber
// declines a path with more guards than it can validate.
function precedingCalls(calls: KeyCall[], before: number, inner?: readonly KeyCall[]) {
  if (!inner) return calls;
  return calls
    .filter((call) => call.end <= before)
    .concat(inner)
    .slice(0, MAX_TESTS_PER_RECEIVER + 1);
}

function outerAccess(
  child: SyntaxNode,
  parent: SyntaxNode,
  name: string,
  access?: ModuleAccess,
): boolean {
  if (LEADING_PATH.has(parent.type)) return parent.firstNamedChild?.id === child.id;
  if (parent.type === 'if_statement') return simpleIndexBranch(parent, name)?.id === child.id;
  if (parent.type === 'statement_block') {
    if (parent.namedChildCount < 2) return true;
    const block = access && possibleShadows(parent);
    const calls = block?.calls?.get(name);
    if (access && calls && calls[0].end <= child.startIndex) {
      if (access.nested) return false;
      // Blocks are visited inside out. Prepend only calls that precede
      // this child. One excess call lets guardedNumber reject overflow.
      access.calls = precedingCalls(calls, child.startIndex, access.calls);
    }
    return (block?.shadows ?? parent.namedChildren).every(
      (statement) => statement.id === child.id || safeSibling(statement, name),
    );
  }
  if (access) access.nested = true;
  return (
    parent.type === 'arrow_function' &&
    parent.childForFieldName('body')?.id === child.id &&
    !hasParameter(parent, name)
  );
}

/** An immutable module value remains visible through an immediately invoked closure
 * or a block of simple declarations unless a parameter or a local shadows it. */
function outerTsFunction(
  subscript: SyntaxNode,
  name: string,
  access?: ModuleAccess,
): SyntaxNode | undefined {
  for (
    let child = subscript, parent = child.parent;
    parent;
    child = parent, parent = parent.parent
  ) {
    if (parent.type === 'function_declaration') {
      const statement = parent.parent?.type === 'export_statement' ? parent.parent : parent;
      if (statement.parent?.type === 'program') return parent;
    }
    if (!outerAccess(child, parent, name, access)) return;
  }
}

export function outerTsIndexParameter(subscript: SyntaxNode, name: string): boolean {
  const fn = outerTsFunction(subscript, name);
  return !!fn && hasParameter(fn, name);
}

function enumMemberToken(node: SyntaxNode): string | undefined {
  if (node.type !== 'member_expression') return;
  const owner = node.childForFieldName('object'),
    member = node.childForFieldName('property');
  if (owner?.type !== 'identifier' || member?.type !== 'property_identifier') return;
  const names = [owner, member].map((id) => canonicalTypeScriptName(id.text));
  if (names.every((n) => /^[$a-zA-Z_][$\w]{0,62}$/.test(n))) return '<enum>.' + names.join('.');
}

function moduleValue(
  subscript: SyntaxNode,
  name: string,
  facts: TsIndexValueFacts,
): ValueFact | undefined {
  const access: ModuleAccess = {};
  const fn = outerTsFunction(subscript, name, access);
  if (!fn || hasParameter(fn, name)) return;
  const statement = fn.parent?.type === 'export_statement' ? fn.parent : fn;
  const root = statement.parent;
  if (!root) return;
  facts.declarations ??= topLevelValues(root);
  const fact = facts.declarations.get(name);
  if (fact?.captured === 'number' || fact?.value === 'number')
    return guardedNumber(access, subscript.startIndex);
  if (fact?.numeric !== undefined || (fact && outerTsFunction(subscript, name))) return fact;
}

export function moduleStringKey(subscript: SyntaxNode, name: string, facts: TsIndexValueFacts) {
  const value = moduleValue(subscript, name, facts)?.stringLiteral;
  return value && literalMethodName(value);
}

function valueAccess(node: SyntaxNode) {
  const invoked = node.type === 'call_expression';
  const constructed = node.type === 'new_expression';
  const id = node.childForFieldName('function') ?? node.childForFieldName('constructor') ?? node;
  if (id.type !== 'identifier' || (!invoked && !constructed && id.id !== node.id)) return;
  const name = canonicalTypeScriptName(id.text);
  return { name, invoked, constructed };
}

export function tsDeclaredIndexValue(
  node: SyntaxNode,
  subscript: SyntaxNode,
  facts: TsIndexValueFacts,
  numericKey: (value: string, preserveName?: boolean) => string | undefined,
): string | undefined {
  if (node.type === 'member_expression') return enumMemberToken(node);
  const access = valueAccess(node);
  if (!access) return;
  const { name, invoked, constructed } = access;
  const fact = moduleValue(subscript, name, facts);
  if (fact?.stringLiteral && !invoked && !constructed) {
    const key = literalMethodName(fact.stringLiteral);
    if (key !== undefined) return numericKey(key, true);
  }
  if (fact?.numeric !== undefined && !invoked && !constructed)
    return typeof fact.captured === 'number' ? numericKey(String(fact.captured)) : fact.captured;
  if (constructed) return fact?.instance;
  if (invoked) return fact?.result;
  return fact?.value;
}
