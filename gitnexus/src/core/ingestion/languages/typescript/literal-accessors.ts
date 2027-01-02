/** Syntax proofs for an immediately invoked literal getter. Lexical binding
 * and assignment order are checked separately by the provider. */
import { outerParenthesizedExpression, type SyntaxNode } from '../../utils/ast-helpers.js';
import { hasMethodModifier } from './callable-fields.js';
import { returnAfterConst, singleReturnExpression } from './default-factory.js';
import { canonicalTypeScriptName } from './identifiers.js';
import { propertyValueNode } from './property-assignment-loop.js';
import { nextStatement } from './write-paths.js';

export function literalPrototype(literal?: SyntaxNode) {
  if (literal?.type !== 'object' || literal.namedChildCount !== 1) return;
  const property = literal.firstNamedChild;
  if (property?.type !== 'pair' || property.childForFieldName('key')?.text !== '__proto__') return;
  const source = property.childForFieldName('value');
  if (source?.type === 'identifier') return source;
}

export function literalDeclaration(literal: SyntaxNode) {
  const declaration = literal.parent;
  if (declaration?.type !== 'variable_declarator' || declaration.childForFieldName('type')) return;
  const statement = declaration.parent;
  if (statement?.namedChildCount === 1 && statement.firstChild?.type === 'const') return statement;
}

// A zero-argument factory can return a fresh object, a private binding, or
// its own receiver after a write to an inert setter. Reject computed keys
// and spreads that could replace the factory during construction.
function factoryMethod(root: SyntaxNode, name: string) {
  let method: SyntaxNode | undefined;
  for (const field of root.namedChildren) {
    if (field.isExtra) continue;
    if (field.type !== 'method_definition') return;
    const key = field.childForFieldName('name');
    if (key?.type !== 'property_identifier') return;
    if (canonicalTypeScriptName(key.text) !== name) continue;
    if (
      method ||
      field.firstChild?.id !== key.id ||
      field.childForFieldName('parameters')?.namedChildCount
    )
      return;
    method = field;
  }
  return method;
}

export function getterFactory(root: SyntaxNode, name: string) {
  const method = factoryMethod(root, name);
  if (!method) return;
  const direct = singleReturnExpression(method);
  if (direct) return { result: direct };
  const body = method.childForFieldName('body');
  const result = body?.lastNamedChild;
  const self = result?.firstNamedChild;
  if (body?.namedChildCount !== 2 || result?.type !== 'return_statement' || self?.type !== 'this')
    return;
  const write = body.firstNamedChild?.firstNamedChild;
  if (
    write?.type !== 'assignment_expression' ||
    write.childForFieldName('right')?.type !== 'identifier'
  )
    return;
  const member = write.childForFieldName('left');
  if (member?.childForFieldName('object')?.type === 'this') return { result: self, member };
}

// The last descriptor owns the key. Unknown spreads or keys after the
// descriptor, and setters that can change the object, invalidate the proof.
export function getterPair(literal: SyntaxNode, matches: (node: SyntaxNode) => boolean) {
  const last = literal.lastNamedChild;
  if (last?.type !== 'method_definition' || !matches(last)) return;
  const previous = last.previousNamedSibling;
  if (hasMethodModifier(last, 'get')) {
    const setter =
      previous?.type === 'method_definition' &&
      matches(previous) &&
      hasMethodModifier(previous, 'set')
        ? previous
        : undefined;
    return { getter: last, setter };
  }
  if (
    hasMethodModifier(last, 'set') &&
    previous?.type === 'method_definition' &&
    hasMethodModifier(previous, 'get') &&
    matches(previous)
  )
    return { getter: previous, setter: last };
}

export function getterExpression(getter: SyntaxNode) {
  const result = singleReturnExpression(getter);
  if (result) return propertyValueNode(result);
  const pair = returnAfterConst(getter.childForFieldName('body'));
  if (
    !pair ||
    pair.returned.type !== 'identifier' ||
    canonicalTypeScriptName(pair.returned.text) !== pair.local
  )
    return;
  const source = pair.initializer;
  if (source.type === 'identifier' && canonicalTypeScriptName(source.text) !== pair.local)
    return source;
}

export function setterTarget(method: SyntaxNode) {
  const parameters = method.childForFieldName('parameters');
  const parameter = parameters?.firstNamedChild;
  const name =
    parameter?.type === 'required_parameter' && !parameter.childForFieldName('value')
      ? parameter.childForFieldName('pattern')
      : parameter;
  if (name?.type !== 'identifier' || parameters?.namedChildCount !== 1) return;
  const body = method.childForFieldName('body');
  const statement = body?.firstNamedChild;
  if (body?.namedChildCount !== 1 || statement?.type !== 'expression_statement') return;
  const write = statement.firstNamedChild;
  if (write?.type !== 'assignment_expression') return;
  const target = write.childForFieldName('left');
  const source = write.childForFieldName('right');
  if (target?.type !== 'identifier' || source?.type !== 'identifier' || source.text !== name.text)
    return;
  const local = canonicalTypeScriptName(target.text);
  if (local !== canonicalTypeScriptName(name.text)) return { local, write };
}

export function followsCallSite(statement: SyntaxNode, call: SyntaxNode) {
  const following = nextStatement(statement);
  if (following?.type === 'expression_statement' || following?.type === 'return_statement')
    return following.firstNamedChild?.id === outerParenthesizedExpression(call).id;
  const declaration = following?.firstNamedChild;
  return (
    following?.type === 'lexical_declaration' &&
    following.namedChildCount === 1 &&
    declaration?.childForFieldName('value')?.id === outerParenthesizedExpression(call).id
  );
}
