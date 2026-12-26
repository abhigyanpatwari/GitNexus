import type { TypeRef } from 'gitnexus-shared';
import { canonicalGoTypeSpelling } from './interpret.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

/** A grouped declaration contributes one parameter for each name, including blanks. */
function parameterTypes(list: SyntaxNode | null, maximum: number): SyntaxNode[] | undefined {
  if (!list) return undefined;
  const types: SyntaxNode[] = [];
  for (const parameter of list.namedChildren) {
    if (parameter.type === 'comment') continue;
    if (parameter.type !== 'parameter_declaration') return undefined;
    const type = parameter.childForFieldName('type');
    const count = Math.max(1, parameter.childrenForFieldName('name').length);
    if (!type || types.length + count > maximum) return undefined;
    for (let slot = 0; slot < count; slot++) types.push(type);
  }
  return types;
}

/** Go ranges over func(yield func(K, V) bool), with zero, one or two yield values. */
export function goIteratorYieldTypes(signature: SyntaxNode): SyntaxNode[] | undefined {
  if (signature.type !== 'function_type' || signature.childForFieldName('result')) return undefined;
  const [callback] = parameterTypes(signature.childForFieldName('parameters'), 1) ?? [];
  if (callback?.type !== 'function_type') return undefined;
  const returnType = callback.childForFieldName('result');
  const result =
    returnType?.type === 'parameter_list' ? parameterTypes(returnType, 1)?.[0] : returnType;
  if (result?.type !== 'type_identifier' || result.text !== 'bool') return undefined;
  return parameterTypes(callback.childForFieldName('parameters'), 2);
}

const DECLARATIONS = new Set([
  'type_spec',
  'type_alias',
  'function_declaration',
  'method_declaration',
  'func_literal',
  'parameter_declaration',
  'var_spec',
  'field_declaration',
]);

// Binding ranges for parameters can cover their whole callable. Index its written
// function types once even when many parameters are ranged in that body.
const byTree = new WeakMap<SyntaxNode['tree'], Map<number, ReadonlyMap<string, SyntaxNode>>>();

function indexSignatures(declaration: SyntaxNode): ReadonlyMap<string, SyntaxNode> {
  const parameters = declaration.childForFieldName('parameters')?.namedChildren ?? [];
  const types = [
    declaration.childForFieldName('type'),
    declaration.childForFieldName('result'),
    ...parameters.map((parameter) => parameter.childForFieldName('type')),
  ];
  const signatures = new Map<string, SyntaxNode>();
  for (const type of types) {
    if (type?.type === 'function_type') signatures.set(canonicalGoTypeSpelling(type.text), type);
  }
  return signatures;
}

/** A type fact points either at its declaration or at the callable that introduced its parameter. */
export function goIteratorSignatureAt(
  root: SyntaxNode,
  ref: TypeRef,
  spelling: string,
): SyntaxNode | undefined {
  const position = ref.lookupPosition ?? ref.bindingRange;
  if (!position) return undefined;
  const point = { row: position.startLine - 1, column: position.startCol };
  let declaration: SyntaxNode | null = root.namedDescendantForPosition(point, point);
  while (declaration && !DECLARATIONS.has(declaration.type)) declaration = declaration.parent;
  if (!declaration) return undefined;
  let signatures = byTree.get(root.tree);
  if (!signatures) {
    signatures = new Map();
    byTree.set(root.tree, signatures);
  }
  let indexed = signatures.get(declaration.id);
  if (!indexed) {
    indexed = indexSignatures(declaration);
    signatures.set(declaration.id, indexed);
  }
  return indexed.get(canonicalGoTypeSpelling(spelling));
}
