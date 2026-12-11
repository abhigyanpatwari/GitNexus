/** Lexical binders inside a function that captures a collection parameter.
 * The loop/pattern/closure variable exists only after its initializer and
 * only inside its body. In particular it cannot change the parameter seen
 * by a sibling nested function. */
import type { CaptureMatch } from 'gitnexus-shared';
import {
  mentionsSwiftTypeParameter,
  swiftArraySpelling,
  swiftOptionalSpelling,
  type SwiftArraySpelling,
} from './array-spelling.js';
import {
  conditionBindingType,
  conditionInitializer,
  swiftInitializerType,
} from './binding-initializer.js';
import {
  BINDERS,
  boundRegion,
  declaredName,
  headerBinds,
  isSameNameOptionalBinding,
} from './condition-binders.js';
import type { ParameterInfo } from '../../method-types.js';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';

interface BindingRegion {
  readonly start: SyntaxNode;
  readonly end: SyntaxNode;
  readonly afterStart?: boolean;
}

function bindingRegion(node: SyntaxNode): BindingRegion | undefined {
  if (node.type === 'guard_statement' || node.type === 'property_declaration') {
    // Declarations and successful guards bind through the rest of this block.
    if (node.parent?.type !== 'statements') return undefined;
    if (node.type === 'guard_statement' && node.nextNamedSibling === null) return undefined;
    return { start: node, end: node.parent, afterStart: true };
  }
  const statements = node.namedChildren.find((child) => child.type === 'statements');
  if (
    node.type === 'if_statement' &&
    node.children.find((child) => child.type === '{')?.nextSibling?.id !== statements?.id
  )
    return undefined;
  const opener = statements?.previousSibling;
  return opener && statements ? { start: opener, end: statements } : undefined;
}

const CONDITIONAL_BINDERS = new Set(['if_statement', 'guard_statement', 'while_statement']);
const WHERE_CLAUSES = new Set(['where_clause', 'where_keyword']);

/** A successful binding is also visible in the remaining conditions or a
 * `where` clause. A guard's failure body separates these from its continuation. */
function visibleRegions(owner: SyntaxNode, identifier: SyntaxNode): BindingRegion[] {
  const body = bindingRegion(owner);
  const ordinary = body ? [body] : [];
  const conditional = CONDITIONAL_BINDERS.has(owner.type);
  const start = conditional
    ? owner.children.find((child) => child.type === ',' && child.startIndex >= identifier.endIndex)
    : owner.namedChildren.find((child) => WHERE_CLAUSES.has(child.type));
  if (!start) return ordinary;
  if (body && owner.type !== 'guard_statement') return [{ start, end: body.end }];
  const delimiter = owner.children.find(
    (child) => child.type === 'else' || child.type === '{' || child.type === ':',
  );
  const end = delimiter?.previousSibling;
  if (!end) return ordinary;
  if (end.endIndex < start.endIndex) return ordinary;
  return [{ start, end }, ...ordinary];
}

function precedingBinding(node: SyntaxNode, name: string): boolean {
  if (node.parent?.type !== 'statements') return false;
  for (let prev = node.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
    if (
      (prev.type === 'property_declaration' || prev.type === 'guard_statement') &&
      headerBinds(prev, name)
    )
      return true;
  }
  return false;
}

function masksParameter(node: SyntaxNode, name: string): boolean {
  if (node.type === 'class_declaration' || node.type === 'protocol_declaration') return true;
  if (node.type !== 'function_declaration' && node.type !== 'init_declaration') return false;
  return node.namedChildren.some(
    (child) =>
      child.type === 'parameter' &&
      child
        .childrenForFieldName('name')
        .some((n) => n.type === 'simple_identifier' && n.text === name),
  );
}

/** A standalone local has its own initializer even after a successful guard. */
function standaloneLocal(owner: SyntaxNode, name: string): boolean {
  const value = owner.childForFieldName('value');
  return (
    owner.type === 'property_declaration' &&
    owner.childForFieldName('name')?.childForFieldName('bound_identifier')?.text === name &&
    (value?.type === 'array_literal' ||
      value?.type === 'simple_identifier' ||
      hasCapturedPropertyType(owner))
  );
}

function seesParameter(
  owner: SyntaxNode,
  body: SyntaxNode,
  name: string,
  standalone = standaloneLocal(owner, name),
): boolean {
  for (
    let node: SyntaxNode | null = owner;
    node !== null && node.id !== body.id;
    node = node.parent
  ) {
    if (masksParameter(node, name)) return false;
    if (standalone) continue;
    if (precedingBinding(node, name)) return false;
    if (node.id !== owner.id && BINDERS.has(node.type) && headerBinds(node, name)) return false;
  }
  return true;
}

interface LexicalType {
  tag: string;
  type: string;
  spelling?: string;
}

function parameterCollection(parameter: ParameterInfo): string {
  const raw = parameter.rawType ?? parameter.type ?? '?';
  return parameter.isVariadic ? `[${raw}]` : raw;
}

function patternType(type: string): LexicalType {
  const array = swiftArraySpelling(type);
  const head = array?.optionalHead ?? array?.arrayHead;
  return head
    ? { tag: '@type-binding.pattern', type: head, spelling: type }
    : { tag: '@type-binding.pattern', type };
}

/** A bare loop variable is typed by the collection it iterates: the parameter's own
 * elements for `for xs in xs`, and unknown for any other collection, whose type this
 * pass does not read. */
function loopVariableBinding(
  identifier: SyntaxNode,
  owner: SyntaxNode,
  array: SwiftArraySpelling,
): LexicalType | undefined {
  const item = owner.childForFieldName('item');
  if (owner.type !== 'for_statement' || item?.namedChildCount !== 1) return undefined;
  const sequence = owner.childForFieldName('collection');
  if (sequence?.type === 'simple_identifier' && sequence.text === identifier.text) {
    return array.arrayHead || array.optional ? undefined : patternType(array.element);
  }
  return patternType('?');
}

function elementBinding(
  identifier: SyntaxNode,
  owner: SyntaxNode,
  collection: string,
): LexicalType {
  const array = swiftArraySpelling(collection);
  if (!array) return patternType('?');
  const loop = loopVariableBinding(identifier, owner, array);
  if (loop) return loop;
  if (!array.arrayHead) return patternType(array.element);
  const sequence = owner.childForFieldName('collection');
  if (
    owner.type === 'for_statement' &&
    sequence?.type === 'simple_identifier' &&
    sequence.text === identifier.text &&
    !array.optional
  ) {
    // The Element associated type is known only after workspace name lookup
    // distinguishes the standard Array from an imported or locally defined type.
    return { tag: '@type-binding.pattern', type: '?', spelling: `${array.container}.Element` };
  }
  return patternType('?');
}

function initializerBinding(identifier: SyntaxNode, value: SyntaxNode): LexicalType {
  if (value.type === 'simple_identifier') {
    return { tag: '@type-binding.alias', type: value.text };
  }
  const callee = value.firstNamedChild;
  if (value.type === 'call_expression' && callee?.type === 'simple_identifier') {
    return { tag: '@type-binding.constructor', type: callee.text };
  }
  return patternType(swiftInitializerType(value)?.text ?? '?');
}

/** `if let xs` over the parameter itself: the collection (or named container) with the
 * optional removed, whether it is written `[T]?`, `Array<T>?` or `Optional<Array<T>>`. */
function unwrappedBinding(collection: string): LexicalType {
  const array = swiftArraySpelling(collection);
  if (array) return patternType(array.container);
  const optional = swiftOptionalSpelling(collection);
  return patternType(optional && !optional.optionalHead ? optional.wrapped : '?');
}

/** `case .some(let x)` matched against an expression with a written optional type
 * binds the payload; any other subject leaves it unknown. */
function somePayloadBinding(identifier: SyntaxNode, owner: SyntaxNode): LexicalType | undefined {
  const pattern = identifier.parent;
  if (pattern?.type !== 'pattern') return undefined;
  const head = pattern.previousNamedSibling;
  if (head?.type !== 'simple_identifier' || head.text !== 'some') return undefined;
  const subject =
    owner.type === 'switch_entry'
      ? owner.parent?.childForFieldName('expr')
      : pattern.nextNamedSibling;
  const optional = swiftOptionalSpelling(swiftInitializerType(subject ?? null)?.text ?? '');
  return patternType(optional?.wrapped ?? '?');
}

/** The initializer that a capture-list item, or the owner's own pattern, assigns to
 * `identifier`; undefined when the identifier is bound some other way. */
function assignedValue(identifier: SyntaxNode, owner: SyntaxNode): SyntaxNode | null | undefined {
  const parent = identifier.parent;
  const capture = parent?.type === 'capture_list_item';
  if (!capture && owner.childForFieldName('name')?.id !== parent?.id) return undefined;
  return (capture ? parent : owner).childForFieldName('value');
}

/** A direct assignment follows its initializer through enclosing scopes. A copy of
 * the parameter's own name (`let xs = xs`) takes the type of whatever `xs` the
 * initializer sees; when that is a nearer binding, the copy inherits it. */
function bindingValue(
  identifier: SyntaxNode,
  owner: SyntaxNode,
  parameter: ParameterInfo,
  body: SyntaxNode,
): LexicalType | undefined {
  const collectionType = parameterCollection(parameter);
  if (isSameNameOptionalBinding(identifier)) return unwrappedBinding(collectionType);
  const parent = identifier.parent;
  if (parent?.type === 'lambda_parameter') {
    const annotation = parent.childrenForFieldName('name')[1];
    if (annotation) return patternType(annotation.text);
  }
  const value = assignedValue(identifier, owner);
  if (value?.type === 'simple_identifier' && value.text === identifier.text) {
    return seesParameter(owner, body, identifier.text, false)
      ? patternType(collectionType)
      : undefined;
  }
  if (value) return initializerBinding(identifier, value);
  const condition = conditionInitializer(identifier);
  if (condition) {
    // The call capture supplies the binding in each successful region.
    if (
      owner.type !== 'while_statement' &&
      !condition.annotation &&
      condition.value &&
      optionalBindingCallee(condition.value)
    )
      return undefined;
    return patternType(conditionBindingType(identifier)?.text ?? '?');
  }
  return somePayloadBinding(identifier, owner) ?? elementBinding(identifier, owner, collectionType);
}

/** `await f()`, `try f()`, `try? await f()` initialize from the call `f()`. */
function unwrapEffects(value: SyntaxNode | null): SyntaxNode | null {
  let node = value;
  while (node?.type === 'await_expression' || node?.type === 'try_expression') {
    node = node.childForFieldName('expr');
  }
  return node;
}

function hasCapturedPropertyType(owner: SyntaxNode): boolean {
  if (owner.type !== 'property_declaration') return false;
  if (owner.namedChildren.some((child) => child.type === 'type_annotation')) return true;
  const value = owner.childForFieldName('value');
  // A wrapped call is typed by the query only when it names its callee bare; a
  // member callee (`try h.make()`) keeps the lexical binding below.
  const call = unwrapEffects(value);
  return (
    value?.type === 'call_expression' ||
    (call?.type === 'call_expression' && call.firstNamedChild?.type === 'simple_identifier')
  );
}

/** Resolve an optional-binding clause VALUE node to its call callee
 *  (`simple_identifier`), unwrapping a single `await`/`try` layer. Returns
 *  null when the value isn't a bare-identifier call (e.g. `optionalVar`,
 *  or `obj.method()` — which must NOT bind to `obj`). */
export function optionalBindingCallee(value: SyntaxNode): SyntaxNode | null {
  let call: SyntaxNode | null = null;
  if (value.type === 'call_expression') {
    call = value;
  } else if (value.type === 'await_expression' || value.type === 'try_expression') {
    for (let j = 0; j < value.namedChildCount; j++) {
      const inner = value.namedChild(j);
      if (inner !== null && inner.type === 'call_expression') {
        call = inner;
        break;
      }
    }
  }
  if (call === null) return null;
  const callee = call.namedChild(0);
  return callee !== null && callee.type === 'simple_identifier' ? callee : null;
}

function scopedBindingAnchor(out: CaptureMatch[], regions: Set<string>, region: BindingRegion) {
  const { start, end } = region;
  const position = region.afterStart ? start.endPosition : start.startPosition;
  const range = {
    startLine: position.row + 1,
    startCol: position.column,
    endLine: end.endPosition.row + 1,
    endCol: end.endPosition.column,
  };
  const key = `${region.afterStart ? start.endIndex : start.startIndex}:${end.endIndex}`;
  if (!regions.has(key)) {
    regions.add(key);
    out.push({ '@scope.block': { name: '@scope.block', text: '', range } });
  }
  return { ...range, endLine: range.startLine, endCol: range.startCol };
}

export function optionalConstructorBindings(
  owner: SyntaxNode,
  identifier: SyntaxNode,
  callee: SyntaxNode,
  regions: Set<string>,
): CaptureMatch[] {
  const out: CaptureMatch[] = [];
  for (const region of visibleRegions(owner, identifier)) {
    const range = scopedBindingAnchor(out, regions, region);
    out.push({
      '@type-binding.constructor': { name: '@type-binding.constructor', text: '', range },
      '@type-binding.name': syntheticCapture('@type-binding.name', identifier, identifier.text),
      '@type-binding.type': syntheticCapture('@type-binding.type', callee, callee.text),
    });
  }
  return out;
}

function addLexicalBinding(
  out: CaptureMatch[],
  regions: Set<string>,
  region: BindingRegion,
  identifier: SyntaxNode,
  owner: SyntaxNode,
  parameter: ParameterInfo,
  body: SyntaxNode,
): void {
  const anchor = scopedBindingAnchor(out, regions, region);
  // Its existing annotation or constructor capture lands in the continuation.
  if (hasCapturedPropertyType(owner)) return;
  const value = bindingValue(identifier, owner, parameter, body);
  if (!value) return;
  const { tag, type, spelling } = value;
  out.push({
    [tag]: { name: tag, text: '', range: anchor },
    '@type-binding.name': syntheticCapture('@type-binding.name', identifier, parameter.name),
    '@type-binding.type': syntheticCapture('@type-binding.type', identifier, type),
    ...(spelling && {
      '@type-binding.declared-spelling': {
        name: '@type-binding.declared-spelling',
        text: spelling,
        range: anchor,
      },
    }),
  });
}

function isIndexedReceiver(identifier: SyntaxNode): boolean {
  const call = identifier.parent;
  if (call?.type !== 'call_expression' || call.firstNamedChild?.id !== identifier.id) return false;
  const argumentsNode = call.lastNamedChild?.firstNamedChild;
  return argumentsNode?.type === 'value_arguments' && argumentsNode.firstChild?.type === '[';
}

export function nestedParameterBindings(
  body: SyntaxNode,
  parameters: readonly ParameterInfo[],
  genericNames: ReadonlySet<string>,
  regions: Set<string>,
): CaptureMatch[] {
  // Named containers need these lexical bindings at subscripts. Other nominal
  // parameters keep the ordinary binding supplied by the surrounding scope.
  const identifiers = body.descendantsOfType('simple_identifier');
  const indexed = new Set(identifiers.filter(isIndexedReceiver).map((id) => id.text));
  const parametersByName = new Map(
    parameters
      .filter((p) => {
        const collection = parameterCollection(p);
        return (
          (swiftArraySpelling(collection) || indexed.has(p.name)) &&
          !mentionsSwiftTypeParameter(collection, genericNames)
        );
      })
      .map((p) => [p.name, p]),
  );
  if (!parametersByName.size) return [];
  const out: CaptureMatch[] = [];
  for (const identifier of identifiers) {
    const parameter = parametersByName.get(identifier.text);
    if (!parameter || !declaredName(identifier)) continue;
    const owner = boundRegion(identifier);
    if (!owner || !seesParameter(owner, body, parameter.name)) continue;
    for (const region of visibleRegions(owner, identifier)) {
      addLexicalBinding(out, regions, region, identifier, owner, parameter, body);
    }
  }
  return out;
}
