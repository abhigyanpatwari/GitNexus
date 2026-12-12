import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  swiftArraySpelling,
  swiftOptionalSpelling,
  swiftOptionalValueType,
} from './array-spelling.js';
import {
  CONDITION_BINDING_NODE_TYPES,
  adjacentToken,
  binderNamed,
  conditionBinderOf,
  declaredName,
  headerBinds,
} from './condition-binders.js';

interface WrittenType {
  text: string;
  syntax?: SyntaxNode;
}

interface Binding {
  type?: WrittenType;
  scope: SyntaxNode;
}

function written(syntax: SyntaxNode | null | undefined): WrittenType | undefined {
  return syntax ? { text: syntax.text, syntax } : undefined;
}

function parameterBinding(
  parameters: SyntaxNode[],
  name: string,
  scope: SyntaxNode,
): Binding | undefined {
  const match = parameters.find((p) => p.childForFieldName('name')?.text === name);
  if (!match) return undefined;
  // The grammar gives the identifier and the written type the same field `name`; the
  // type is the second. An implicitly unwrapped `T!` is the type node plus a `!` token.
  const annotation = match.childrenForFieldName('name')[1];
  const type = written(annotation);
  if (type && match.children.some((c) => c.type === '...')) {
    return { type: { text: `[${type.text}]` }, scope };
  }
  if (type && match.children.some((c) => c.type === '!')) {
    return { type: { text: `${type.text}!` }, scope };
  }
  return { type, scope };
}

/** Follow the tuple component containing the declaration, including nested patterns. */
function tupleLocalType(
  pattern: SyntaxNode,
  identifier: SyntaxNode,
  type: WrittenType | undefined,
): WrittenType | undefined {
  const elements = pattern.namedChildren.filter((child) => child.type === 'pattern');
  if (!elements.length) return type;
  if (type?.syntax?.type !== 'tuple_type') return undefined;
  const components = type.syntax.childrenForFieldName('element');
  if (components.length !== elements.length) return undefined;
  const index = elements.findIndex(
    (element) =>
      element.startIndex <= identifier.startIndex && identifier.endIndex <= element.endIndex,
  );
  if (index < 0) return undefined;
  return tupleLocalType(
    elements[index],
    identifier,
    written(components[index].childrenForFieldName('name').at(-1)),
  );
}

function localPropertyBinding(
  declaration: SyntaxNode,
  name: string,
  scope: SyntaxNode,
): Binding | undefined {
  const pattern = declaration.childForFieldName('name');
  if (!pattern) return undefined;
  const single = pattern.childForFieldName('bound_identifier')?.text === name;
  const nested =
    !single &&
    pattern
      .descendantsOfType('simple_identifier')
      .find((id) => id.text === name && declaredName(id));
  if (!single && !nested) return undefined;
  const annotation = declaration.namedChildren
    .find((c) => c.type === 'type_annotation')
    ?.childForFieldName('name');
  const type = written(annotation) ?? swiftInitializerType(declaration.childForFieldName('value'));
  return { type: nested ? tupleLocalType(pattern, nested, type) : type, scope };
}

function precedingLocal(node: SyntaxNode, name: string): Binding | undefined {
  if (node.parent?.type !== 'statements') return undefined;
  for (let prev = node.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
    // A successful guard binds through the rest of its block.
    const guarded = prev.type === 'guard_statement' ? binderNamed(prev, name) : undefined;
    if (guarded) return { type: conditionBindingType(guarded), scope: node.parent };
    if (prev.type !== 'property_declaration') continue;
    const local = localPropertyBinding(prev, name, node.parent);
    if (local) return local;
  }
  return undefined;
}

const UNTYPED_BINDERS = new Set(['for_statement', 'switch_entry', 'catch_block']);

/** Resolve the collection where it is evaluated, outside the loop binding.
 * In `for xs in other`, the element comes from `other` even when a parameter is named `xs`. */
function loopElementType(loop: SyntaxNode, name: string): WrittenType | undefined {
  if (loop.type !== 'for_statement') return undefined;
  const item = loop.childForFieldName('item');
  const sequence = loop.childForFieldName('collection');
  const bare =
    item?.childForFieldName('bound_identifier')?.text === name && item.namedChildCount === 1;
  if (!bare || sequence?.type !== 'simple_identifier') return undefined;
  const array = swiftArraySpelling(swiftInitializerType(sequence)?.text ?? '');
  return array && !array.arrayHead && !array.requiresUnwrap ? { text: array.element } : undefined;
}

/** A bare switch binder receives the whole subject. Payload and tuple patterns
 * need their own component evidence, and comma-separated alternatives can bind differently. */
export function swiftSwitchBindingType(entry: SyntaxNode, name: string): WrittenType | undefined {
  const cases = entry.namedChildren.filter((child) => child.type === 'switch_pattern');
  const pattern = cases.length === 1 ? cases[0].firstNamedChild : null;
  if (pattern?.childForFieldName('bound_identifier')?.text !== name) return undefined;
  if (
    pattern.namedChildren.some(
      (child) => child.type !== 'simple_identifier' && child.type !== 'value_binding_pattern',
    )
  )
    return undefined;
  return swiftInitializerType(entry.parent?.childForFieldName('expr') ?? null);
}

/** A loop variable, case pattern or catch pattern hides an outer `name` inside its body.
 * A loop over a written array types it by the element; the others have no written type
 * here, so the lookup stops with an untyped binding. */
function untypedBinding(node: SyntaxNode, name: string): Binding | undefined {
  const parent = node.parent;
  if (node.type !== 'statements' || !parent || !UNTYPED_BINDERS.has(parent.type)) return undefined;
  return headerBinds(parent, name)
    ? {
        type:
          parent.type === 'switch_entry'
            ? swiftSwitchBindingType(parent, name)
            : loopElementType(parent, name),
        scope: parent,
      }
    : undefined;
}

/** A later condition of an `if let` / `while let`, or its successful arm. */
function conditionBinding(node: SyntaxNode, name: string): Binding | undefined {
  const bound = conditionBinderOf(node, name);
  return bound && node.parent
    ? { type: conditionBindingType(bound), scope: node.parent }
    : undefined;
}

function closureBinding(lambda: SyntaxNode, name: string): Binding | undefined {
  const parameters = lambda.childForFieldName('type')?.descendantsOfType('lambda_parameter') ?? [];
  const param = parameterBinding(parameters, name, lambda);
  if (param) return param;
  const item = lambda
    .childForFieldName('captures')
    ?.namedChildren.find(
      (c) => c.childForFieldName('name')?.text === name && c.childForFieldName('value'),
    );
  return item
    ? { type: swiftInitializerType(item.childForFieldName('value')), scope: lambda }
    : undefined;
}

function enclosingBinding(node: SyntaxNode, name: string): Binding | undefined {
  if (node.type === 'statements' && node.parent?.type === 'lambda_literal') {
    return closureBinding(node.parent, name);
  }
  if (node.type === 'function_declaration' || node.type === 'init_declaration') {
    return parameterBinding(
      node.namedChildren.filter((c) => c.type === 'parameter'),
      name,
      node,
    );
  }
  return undefined;
}

/** Find the binding visible where an initializer or subscript is evaluated.
 * A capture initializer runs outside its closure's parameter and capture scope. */
export function swiftWrittenBinding(site: SyntaxNode, name: string): Binding | undefined {
  for (let node: SyntaxNode | null = site; node; node = node.parent) {
    if (node.type === 'class_declaration' || node.type === 'protocol_declaration') return undefined;
    const binding =
      precedingLocal(node, name) ??
      conditionBinding(node, name) ??
      untypedBinding(node, name) ??
      enclosingBinding(node, name);
    if (binding) return binding;
  }
  return undefined;
}

function memberType(value: SyntaxNode): WrittenType | undefined {
  const base = swiftInitializerType(value.childForFieldName('target'));
  const member = value.childForFieldName('suffix')?.childForFieldName('suffix');
  if (!base || !member) return undefined;
  if (base.syntax?.type === 'tuple_type') {
    const items = base.syntax.childrenForFieldName('element');
    const item =
      member.type === 'integer_literal'
        ? items[Number(member.text)]
        : items.find(
            (i) =>
              i.childForFieldName('name')?.text === member.text &&
              i.childrenForFieldName('name').length > 1,
          );
    return written(item?.childrenForFieldName('name').at(-1));
  }
  const array = swiftArraySpelling(base.text);
  if (
    array &&
    !array.arrayHead &&
    !array.requiresUnwrap &&
    (member.text === 'first' || member.text === 'last')
  ) {
    return { text: swiftOptionalValueType(array.element) };
  }
  return undefined;
}

/** `e as T` and `e as! T` have type `T`; `e as? T` has type `T?`. */
function castType(value: SyntaxNode): WrittenType | undefined {
  const target = value.childForFieldName('name');
  if (!target) return undefined;
  const conditional = value.children.some((c) => c.type === 'as_operator' && c.text === 'as?');
  return conditional ? { text: swiftOptionalValueType(target.text) } : written(target);
}

export function swiftInitializerType(value: SyntaxNode | null): WrittenType | undefined {
  // A single, unlabeled expression in parentheses keeps its type. Tuples do not.
  while (value?.type === 'tuple_expression') {
    const values = value.childrenForFieldName('value');
    if (
      values.length !== 1 ||
      value.childForFieldName('name') ||
      value.children.some((c) => c.type === ',')
    )
      return undefined;
    value = values[0];
  }
  if (!value) return undefined;
  switch (value.type) {
    case 'simple_identifier':
      return swiftWrittenBinding(value, value.text)?.type;
    case 'navigation_expression':
      return memberType(value);
    case 'array_literal': {
      const elements = value
        .childrenForFieldName('element')
        .map((e) => swiftInitializerType(e)?.text);
      const element = elements[0];
      return element && elements.every((e) => e === element) ? { text: `[${element}]` } : undefined;
    }
    case 'as_expression':
      return castType(value);
    case 'postfix_expression': {
      if (value.childForFieldName('operation')?.type !== 'bang') return undefined;
      const wrapped = swiftOptionalSpelling(
        swiftInitializerType(value.childForFieldName('target'))?.text ?? '',
      );
      return wrapped ? { text: wrapped.wrapped } : undefined;
    }
    default:
      return undefined;
  }
}

/** The initializer of `if let x = e`, `guard var x = e`, `while let x = e` and
 * `if case let x? = e`, and whether the binding removes one optional layer (a plain
 * `if case let x = e` keeps it). The condition list is flat, so `x` is followed by an
 * optional `: Type` annotation, an optional `?`, then `=` and the initializer. The
 * shorthand `if let x` reads the `x` it unwraps. */
export function conditionInitializer(
  bound: SyntaxNode,
): { value: SyntaxNode; unwrap: boolean; annotation?: SyntaxNode } | undefined {
  if (!bound.parent || !CONDITION_BINDING_NODE_TYPES.has(bound.parent.type)) return undefined;
  const pattern = adjacentToken(bound, 'previousSibling');
  if (pattern?.type !== 'value_binding_pattern') return undefined;
  const next = adjacentToken(bound, 'nextSibling');
  const annotation = next?.type === 'type_annotation' ? next : undefined;
  const after = annotation ? adjacentToken(annotation, 'nextSibling') : next;
  const optionalPattern = after?.type === '?';
  const assign = optionalPattern ? adjacentToken(after, 'nextSibling') : after;
  const isCase = adjacentToken(pattern, 'previousSibling')?.type === 'case';
  if (assign?.type === '=') {
    const value = adjacentToken(assign, 'nextSibling');
    return value ? { value, unwrap: optionalPattern || !isCase, annotation } : undefined;
  }
  const shorthand = !isCase && [',', '{', 'else'].includes(assign?.type ?? '');
  return shorthand ? { value: bound, unwrap: true } : undefined;
}

/** The type a condition binder gives its name: the written type of its initializer
 * with one optional layer removed when the pattern unwraps. A written `: Type` is the
 * type of the binding itself. */
export function conditionBindingType(bound: SyntaxNode): WrittenType | undefined {
  const initializer = conditionInitializer(bound);
  if (initializer?.annotation) return written(initializer.annotation.firstNamedChild);
  const type = swiftInitializerType(initializer?.value ?? null);
  if (!initializer || !type) return undefined;
  if (!initializer.unwrap) return type;
  const optional = swiftOptionalSpelling(type.text);
  return optional ? { text: optional.wrapped } : undefined;
}
