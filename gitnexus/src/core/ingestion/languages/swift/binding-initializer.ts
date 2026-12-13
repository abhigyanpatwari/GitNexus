import type { SyntaxNode } from '../../utils/ast-helpers.js';
import {
  swiftArraySpelling,
  swiftOptionalSpelling,
  swiftOptionalValueType,
} from './array-spelling.js';
import {
  CONDITION_BINDING_NODE_TYPES,
  adjacentToken,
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
  pattern: SyntaxNode,
  identifier: SyntaxNode,
  scope: SyntaxNode,
): Binding {
  // Each comma-separated pattern owns its own annotation and initializer.
  const next = adjacentToken(pattern, 'nextSibling');
  let type: WrittenType | undefined;
  if (next?.type === 'type_annotation') type = written(next.childForFieldName('name'));
  else if (next?.type === '=') type = swiftInitializerType(adjacentToken(next, 'nextSibling'));
  return { type: tupleLocalType(pattern, identifier, type), scope };
}

interface LocalDeclaration {
  statement: SyntaxNode;
  end: number;
  read: () => Binding;
  binding?: Binding;
}

// Build the declaration list once per block. Reading initializer types eagerly
// would recurse into this same lookup for declarations like `let copy = xs`.
const blockDeclarations = new WeakMap<
  SyntaxNode['tree'],
  Map<number, Map<string, LocalDeclaration[]>>
>();

function declarationsIn(scope: SyntaxNode): Map<string, LocalDeclaration[]> {
  let blocks = blockDeclarations.get(scope.tree);
  if (!blocks) {
    blocks = new Map();
    blockDeclarations.set(scope.tree, blocks);
  }
  const cached = blocks.get(scope.id);
  if (cached) return cached;
  const declarations = new Map<string, LocalDeclaration[]>();
  const add = (id: SyntaxNode, statement: SyntaxNode, end: number, read: () => Binding) => {
    const entries = declarations.get(id.text) ?? [];
    entries.push({ statement, end, read });
    declarations.set(id.text, entries);
  };
  const addProperty = (statement: SyntaxNode) => {
    const patterns = statement.childrenForFieldName('name');
    for (const [i, pattern] of patterns.entries()) {
      const end = patterns[i + 1]?.startIndex ?? statement.endIndex;
      for (const id of pattern.descendantsOfType('simple_identifier')) {
        if (declaredName(id))
          add(id, statement, end, () => localPropertyBinding(pattern, id, scope));
      }
    }
  };
  const addGuard = (statement: SyntaxNode) => {
    for (const bound of statement.childrenForFieldName('bound_identifier')) {
      add(bound, statement, statement.endIndex, () => ({
        type: conditionBindingType(bound),
        scope,
      }));
    }
    // A guard-case payload hides the previous declaration even when its
    // type cannot be read. Ignore names in the failure body.
    for (const part of statement.namedChildren) {
      if (part.type !== 'pattern') continue;
      for (const id of part.descendantsOfType('simple_identifier')) {
        if (declaredName(id)) add(id, statement, statement.endIndex, () => ({ scope }));
      }
    }
  };
  for (const statement of scope.namedChildren) {
    if (statement.type === 'guard_statement') {
      addGuard(statement);
    } else if (statement.type === 'property_declaration') {
      addProperty(statement);
    }
  }
  blocks.set(scope.id, declarations);
  return declarations;
}

/** Find the most recent declaration complete at the read site. Index once
 * per statement list, including when many loop headers reuse a name. */
function localBefore(
  scope: SyntaxNode,
  name: string,
  position: number,
): LocalDeclaration | undefined {
  const entries = declarationsIn(scope).get(name);
  if (!entries) return undefined;
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (entries[mid].end <= position) lo = mid + 1;
    else hi = mid;
  }
  return entries[lo - 1];
}

export function precedingSwiftDeclaration(node: SyntaxNode, name: string): SyntaxNode | undefined {
  const scope = node.parent;
  return scope?.type === 'statements'
    ? localBefore(scope, name, node.startIndex)?.statement
    : undefined;
}

function precedingLocal(node: SyntaxNode, name: string): Binding | undefined {
  const parent = node.parent;
  const scope = parent?.type === 'property_declaration' ? parent.parent : parent;
  if (scope?.type !== 'statements') return undefined;
  const entry = localBefore(scope, name, node.startIndex);
  if (!entry) return undefined;
  entry.binding ??= entry.read();
  return entry.binding;
}

const UNTYPED_BINDERS = new Set(['for_statement', 'switch_entry', 'catch_block']);

/** A dictionary iteration yields one (key, value) tuple per entry. Read the
 * grammar's type children so nested dictionaries keep their component types. */
export function swiftDictionaryEntry(type: SyntaxNode | undefined): string | undefined {
  if (type?.type !== 'dictionary_type') return undefined;
  const pair = type.childrenForFieldName('name');
  return pair.length === 2 ? `(${pair[0].text}, ${pair[1].text})` : undefined;
}

/** Resolve the collection where it is evaluated, outside the loop binding.
 * In `for xs in other`, the element comes from `other` even when a parameter is named `xs`. */
function loopElementType(loop: SyntaxNode, name: string): WrittenType | undefined {
  if (loop.type !== 'for_statement') return undefined;
  const item = loop.childForFieldName('item');
  const sequence = loop.childForFieldName('collection');
  const bare =
    item?.childForFieldName('bound_identifier')?.text === name && item.namedChildCount === 1;
  if (!bare || (sequence?.type !== 'simple_identifier' && sequence?.type !== 'array_literal'))
    return undefined;
  const source = swiftInitializerType(sequence);
  const entry = swiftDictionaryEntry(source?.syntax);
  if (entry) return { text: entry };
  const array = swiftArraySpelling(source?.text ?? '');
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

/** The single argument of these closures receives one element of the collection. */
const ELEMENT_CLOSURES = new Set([
  'map',
  'forEach',
  'filter',
  'compactMap',
  'flatMap',
  'allSatisfy',
]);

export function swiftElementClosureCallee(lambda: SyntaxNode): SyntaxNode | undefined {
  const parameters = lambda.childForFieldName('type')?.descendantsOfType('lambda_parameter');
  const call = lambda.parent?.type === 'call_suffix' ? lambda.parent.parent : undefined;
  const callee = call?.firstNamedChild;
  if (parameters?.length !== 1 || callee?.type !== 'navigation_expression') return undefined;
  const method = callee.childForFieldName('suffix')?.childForFieldName('suffix')?.text;
  return ELEMENT_CLOSURES.has(method ?? '') ? callee : undefined;
}

function literalClosureParameter(lambda: SyntaxNode): WrittenType | undefined {
  const target = swiftElementClosureCallee(lambda)?.childForFieldName('target');
  if (target?.type !== 'array_literal' && target?.type !== 'simple_identifier') return undefined;
  const array = swiftArraySpelling(swiftInitializerType(target)?.text ?? '');
  return array && !array.requiresUnwrap ? { text: array.element } : undefined;
}

function closureBinding(lambda: SyntaxNode, name: string): Binding | undefined {
  const parameters = lambda.childForFieldName('type')?.descendantsOfType('lambda_parameter') ?? [];
  const param = parameterBinding(parameters, name, lambda);
  if (param) return { scope: lambda, type: param.type ?? literalClosureParameter(lambda) };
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

/** A zero-argument member can hide a nominal initializer. Read a simple
 * written result only when the enclosing type supplies a unique method. */
function factoryReturnType(member: SyntaxNode): string | undefined {
  if (member.type !== 'function_declaration') return;
  if (
    member.children.some(
      (n) =>
        n.type === 'parameter' ||
        n.type === 'type_parameters' ||
        n.type === 'modifiers' ||
        n.type === 'throws' ||
        n.type === 'async',
    )
  )
    return;
  const result = member.childrenForFieldName('name')[1];
  return result?.type === 'user_type' && result.namedChildCount === 1 ? result.text : undefined;
}

function visibleFactoryResult(value: SyntaxNode, name: string): string | undefined {
  for (let node = value.parent; node; node = node.parent) {
    const body = node.type === 'class_body' || node.type === 'enum_class_body';
    if (!body && node.type !== 'statements' && node.type !== 'source_file') continue;
    const matches = node.namedChildren.filter(
      (n) =>
        (n.type === 'function_declaration' || (body && n.type === 'property_declaration')) &&
        n.childForFieldName('name')?.text === name,
    );
    if (matches.length)
      return body && matches.length === 1 ? factoryReturnType(matches[0]) : undefined;
  }
  return name;
}

/** Match the same direct constructor spelling as @reference.call.constructor.
 * A local callable with that spelling takes precedence over a nominal type. */
function literalElementType(value: SyntaxNode): string | undefined {
  if (value.type !== 'call_expression') return swiftInitializerType(value)?.text;
  const callee = value.firstNamedChild;
  if (
    callee?.type !== 'simple_identifier' ||
    !/^\p{Lu}/u.test(callee.text) ||
    value.namedChildCount !== 2 ||
    value.lastNamedChild?.text !== '()' ||
    swiftWrittenBinding(value, callee.text)
  )
    return undefined;
  return visibleFactoryResult(value, callee.text);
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
      const elements = value.childrenForFieldName('element').map(literalElementType);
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
