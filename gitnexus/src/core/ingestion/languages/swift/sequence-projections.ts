import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { canonicalName, SWIFT_TYPE_IDENT } from './identifiers.js';
import { swiftArraySpelling } from './array-spelling.js';
import { omissible } from './parameter-shape.js';

const SIMPLE_NAME = new RegExp('^' + SWIFT_TYPE_IDENT + '$', 'u');

export interface SwiftForEachSignature {
  readonly input?: string;
  readonly element?: string;
}

/** A single equality can rule a collection specialization in or out.
 * An unsupported constraint must not silently select the standard overload. */
function elementConstraint(extension: SyntaxNode, method: SyntaxNode): string | null | undefined {
  const constraints = [...extension.namedChildren, ...method.namedChildren].filter(
    (child) => child.type === 'type_constraints',
  );
  if (!constraints.length) return undefined;
  const requirements = constraints[0].descendantsOfType('type_constraint');
  const eq = requirements[0]?.firstNamedChild;
  if (constraints.length !== 1 || requirements.length !== 1 || eq?.type !== 'equality_constraint')
    return null;
  const left = eq.childForFieldName('constrained_type')?.text;
  const right = eq.childForFieldName('name')?.text;
  if (left !== 'Element' && right !== 'Element') return null;
  const element = left === 'Element' ? right : left;
  return element && SIMPLE_NAME.test(element) ? element : null;
}

function callbackInput(parameter: SyntaxNode): string | undefined {
  const closure = parameter.childrenForFieldName('name').at(-1);
  if (closure?.type !== 'function_type') return;
  const args = closure.childForFieldName('params')?.childrenForFieldName('element');
  const type = args?.[0]?.childrenForFieldName('name').at(-1)?.text;
  if (args?.length !== 1 || !type || !SIMPLE_NAME.test(type)) return;
  return type;
}

/** Only instance overloads accepting the trailing closure can affect its binder. */
export function swiftForEachOverload(
  extension: SyntaxNode,
  method: SyntaxNode,
): SwiftForEachSignature | undefined {
  if (
    method.type !== 'function_declaration' ||
    method.childForFieldName('name')?.text !== 'forEach'
  )
    return;
  const modifiers = method.namedChildren.find((child) => child.type === 'modifiers');
  if (modifiers?.children.some((m) => m.text === 'static' || m.text === 'class')) return;
  const params = method.namedChildren.filter((child) => child.type === 'parameter');
  if (!params.length) return;
  const required = params.filter((p) => !omissible(p));
  if (required.length > 1) return;
  const parameter = required[0] ?? params[params.length - 1];
  const type = parameter.childrenForFieldName('name').at(-1);
  // A scalar overload and a method with another required argument cannot
  // take a lone trailing closure. An opaque callback alias remains undecided.
  if (
    type?.type === 'user_type' &&
    /^(?:Swift\.)?(?:Int|String|Bool|Float|Double)$/u.test(type.text)
  )
    return;
  if (method.namedChildren.some((child) => child.type === 'type_parameters')) return {};
  const element = elementConstraint(extension, method);
  if (element === null) return {};
  const input = callbackInput(parameter);
  return { element, input };
}

/** Sequence.Element is determined by the iterator, independently of the
 * generic parameters of a user-defined collection such as Set<T>. */
export function swiftDeclaredSequenceElement(nominal: SyntaxNode): string | undefined {
  if (
    !nominal.namedChildren.some(
      (child) =>
        child.type === 'inheritance_specifier' &&
        ['Sequence', 'Swift.Sequence'].includes(
          child.childForFieldName('inherits_from')?.text ?? '',
        ),
    )
  )
    return;
  const members = nominal.childForFieldName('body')?.namedChildren ?? [];
  const iterators = members.filter(
    (fn) =>
      fn.type === 'function_declaration' &&
      fn.childForFieldName('name')?.text === 'makeIterator' &&
      !fn.namedChildren.some((child) => child.type === 'parameter'),
  );
  if (iterators.length !== 1) return;
  const result = iterators[0].childrenForFieldName('name').at(-1);
  if (
    result?.type !== 'user_type' ||
    !['IndexingIterator', 'Swift.IndexingIterator'].includes(result.text.split('<')[0])
  )
    return;
  const collection = result.namedChildren.find((n) => n.type === 'type_arguments')?.firstNamedChild;
  if (collection?.type !== 'array_type') return;
  const element = swiftArraySpelling(collection.text)?.element;
  if (!element || !SIMPLE_NAME.test(element)) return;
  const generics = nominal.namedChildren.find((n) => n.type === 'type_parameters');
  if (
    generics?.descendantsOfType('type_parameter').some((p) => p.firstNamedChild?.text === element)
  )
    return;
  return canonicalName(element);
}
