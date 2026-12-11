/** Lexical binders inside a function that captures a collection parameter.
 * The loop/pattern/closure variable exists only after its initializer and
 * only inside its body. In particular it cannot change the parameter seen
 * by a sibling nested function. */
import type { CaptureMatch } from 'gitnexus-shared';
import type { ParameterInfo } from '../../method-types.js';
import { derivedPatternType } from './pattern-binding-type.js';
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

const BINDERS = new Set([
  'for_statement',
  'switch_entry',
  'catch_block',
  'if_statement',
  'guard_statement',
  'while_statement',
  'lambda_literal',
  'property_declaration',
]);

function boundRegion(nameNode: SyntaxNode): SyntaxNode | undefined {
  for (let node = nameNode.parent; node !== null; node = node.parent) {
    if (BINDERS.has(node.type)) return node;
    if (node.type === 'statements' || node.type === 'parameter') return undefined;
  }
  return undefined;
}

function declaredName(node: SyntaxNode): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (parent.type === 'capture_list_item' && !parent.childForFieldName('value')) return false;
  if (parent.type === 'lambda_parameter' || parent.type === 'capture_list_item')
    return parent.childForFieldName('name')?.id === node.id;
  if (parent.childrenForFieldName('bound_identifier').some((bound) => bound.id === node.id))
    return true;
  if (parent.type !== 'pattern' || parent.childCount !== 1) return false;
  // Tuple patterns in a declaration/iteration can have bare identifier leaves.
  // An expression pattern in a switch can instead refer to an existing value.
  let pattern = parent;
  while (pattern.parent?.type === 'pattern') {
    pattern = pattern.parent;
    if (pattern.namedChildren.some((c) => c.type === 'value_binding_pattern')) return true;
  }
  const owner = pattern.parent;
  return (
    (owner?.type === 'for_statement' && owner.childForFieldName('item')?.id === pattern.id) ||
    (owner?.type === 'property_declaration' && owner.childForFieldName('name')?.id === pattern.id)
  );
}

function headerBinds(owner: SyntaxNode, name: string): boolean {
  const end =
    owner.namedChildren.find((child) => child.type === 'statements')?.startIndex ??
    owner.childForFieldName('value')?.startIndex ??
    owner.endIndex;
  return owner
    .descendantsOfType('simple_identifier')
    .some(
      (id) =>
        id.startIndex < end &&
        id.text === name &&
        declaredName(id) &&
        boundRegion(id)?.id === owner.id,
    );
}

function precedingBinding(node: SyntaxNode, name: string): SyntaxNode | undefined {
  if (node.parent?.type !== 'statements') return undefined;
  for (let prev = node.previousNamedSibling; prev; prev = prev.previousNamedSibling) {
    if (
      (prev.type === 'property_declaration' || prev.type === 'guard_statement') &&
      headerBinds(prev, name)
    )
      return prev;
  }
  return undefined;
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

/** The nearest declaration between `owner` and the function body that hides
 * the parameter `name`; undefined when the parameter is still the one seen. */
function shadowOf(owner: SyntaxNode, body: SyntaxNode, name: string): SyntaxNode | undefined {
  for (
    let node: SyntaxNode | null = owner;
    node !== null && node.id !== body.id;
    node = node.parent
  ) {
    if (masksParameter(node, name)) return node;
    const preceding = precedingBinding(node, name);
    if (preceding) return preceding;
    // A stored local takes effect after its initializer, including closures in it.
    if (
      node.type !== 'property_declaration' &&
      node.id !== owner.id &&
      BINDERS.has(node.type) &&
      headerBinds(node, name)
    )
      return node;
  }
  return undefined;
}

/** An earlier clause of the same `if`/`guard`/`while` header binds `name`, so the
 * parameter of that name is not the one the later clause reads. */
function boundEarlier(owner: SyntaxNode, identifier: SyntaxNode, name: string): boolean {
  return (
    CONDITIONAL_BINDERS.has(owner.type) &&
    owner
      .descendantsOfType('simple_identifier')
      .some(
        (id) =>
          id.startIndex < identifier.startIndex &&
          id.text === name &&
          declaredName(id) &&
          boundRegion(id)?.id === owner.id,
      )
  );
}

interface BindingScope {
  readonly body: SyntaxNode;
  readonly parameters: readonly ParameterInfo[];
}

/** The type written for `name` where `owner` reads it: a parameter, or an
 * annotated local declared before `owner`. Anything else is unknown. */
function writtenTypeOf(name: string, owner: SyntaxNode, scope: BindingScope): string | undefined {
  const shadow = shadowOf(owner, scope.body, name);
  if (!shadow) {
    // The written spelling keeps a qualifier (`Holder.K`) that `type` has dropped.
    const parameter = scope.parameters.find((p) => p.name === name);
    return parameter?.rawType ?? parameter?.type ?? undefined;
  }
  return annotatedLocalType(shadow, owner, name, scope);
}

/** An immutable local initialized by a direct call to a single file-level factory
 * can use the return type written on that declaration. */
function factoryResult(local: SyntaxNode, scope: BindingScope): string | undefined {
  const value = local.childForFieldName('value');
  const callable = value?.firstNamedChild;
  if (
    local.firstNamedChild?.text !== 'let' ||
    value?.type !== 'call_expression' ||
    callable?.type !== 'simple_identifier' ||
    value.namedChildCount !== 2 ||
    value.lastNamedChild?.text !== '()'
  )
    return undefined;
  const name = callable.text;
  const root = scope.body.parent?.parent;
  if (
    root?.type !== 'source_file' ||
    scope.parameters.some((p) => p.name === name) ||
    shadowOf(local, scope.body, name)
  )
    return undefined;
  // A local function can be referenced before its declaration.
  if (
    scope.body
      .descendantsOfType('function_declaration')
      .some((fn) => fn.childForFieldName('name')?.text === name)
  )
    return undefined;
  const matches = root.namedChildren.filter(
    (decl) => decl.childForFieldName('name')?.text === name,
  );
  if (matches.length !== 1) return undefined;
  const fn = matches[0];
  const id = fn.childForFieldName('name');
  if (
    fn.type !== 'function_declaration' ||
    id?.nextSibling?.type !== '(' ||
    id.nextSibling.nextSibling?.type !== ')'
  )
    return undefined;
  const arrow = id.nextSibling.nextSibling.nextSibling;
  return arrow?.type === '->' ? arrow.nextNamedSibling?.text : undefined;
}

function annotatedLocalType(
  shadow: SyntaxNode,
  owner: SyntaxNode,
  name: string,
  scope: BindingScope,
): string | undefined {
  if (shadow.type !== 'property_declaration' || shadow.endIndex > owner.startIndex)
    return undefined;
  const annotation = shadow.namedChildren.find(
    (child) => child.type === 'type_annotation',
  )?.firstNamedChild;
  const pattern = shadow.childForFieldName('name');
  if (!pattern) return undefined;
  if (pattern.childForFieldName('bound_identifier')?.text === name)
    return annotation?.text ?? factoryResult(shadow, scope);
  if (!annotation) return undefined;
  const bound = pattern
    .descendantsOfType('simple_identifier')
    .find((id) => id.text === name && declaredName(id));
  return bound && derivedPatternType(shadow, bound, () => undefined);
}

/** A direct assignment takes the type of its initializer. The scope extractor
 * follows an alias through enclosing scopes, including inside captured functions. */
function bindingValue(
  identifier: SyntaxNode,
  owner: SyntaxNode,
  parameter: ParameterInfo,
  scope: BindingScope,
) {
  const parent = identifier.parent;
  if (parent?.type === 'lambda_parameter') {
    // The grammar labels both the identifier and its annotation as `name`.
    const annotation =
      parent
        .childrenForFieldName('name')
        .find((child) => child.startIndex > identifier.endIndex && child.isNamed) ??
      parent.childForFieldName('type');
    if (annotation) return { tag: '@type-binding.pattern', type: annotation.text };
  }
  const declaration = parent?.type === 'capture_list_item' ? parent : owner;
  const value = declaration.childForFieldName('value');
  const standalone =
    parent?.type === 'capture_list_item' || owner.childForFieldName('name')?.id === parent?.id;
  // A written annotation names the type, whatever the initializer is.
  const annotated =
    owner.type === 'property_declaration' &&
    owner.namedChildren.some((child) => child.type === 'type_annotation');
  if (standalone && !annotated) {
    if (value?.type === 'simple_identifier') {
      if (value.text === identifier.text)
        return {
          tag: '@type-binding.pattern',
          type: writtenTypeOf(parameter.name, owner, scope) ?? '?',
        };
      return { tag: '@type-binding.alias', type: value.text };
    }
    if (owner.type === 'property_declaration') {
      return { tag: '@type-binding.pattern', type: '?' };
    }
  }
  // Otherwise the variable takes the type of the expression it is matched
  // against: the same-named parameter only when that is the expression.
  const derived = derivedPatternType(owner, identifier, (name) =>
    boundEarlier(owner, identifier, name) ? undefined : writtenTypeOf(name, owner, scope),
  );
  return { tag: '@type-binding.pattern', type: derived ?? '?' };
}

/** `await f()`, `try f()`, `try? await f()` initialize from the call `f()`. */
function unwrapEffects(value: SyntaxNode | null): SyntaxNode | null {
  let node = value;
  while (node?.type === 'await_expression' || node?.type === 'try_expression') {
    node = node.childForFieldName('expr');
  }
  return node;
}

function isArrayOrNamedType(type: SyntaxNode | null | undefined): boolean {
  if (type?.type === 'array_type') return true;
  return type?.type === 'user_type' && type.namedChildren.some((c) => c.type === 'type_identifier');
}

/** The annotation shapes the scope query types: `T` (also `Array<T>`, typed as
 * `Array`), `[T]`, `T?` and `[T]?` on a single name (query.ts). A tuple,
 * function, `some`/`any`, dictionary sugar or parenthesised type is not, so the
 * lexical binding reads it. */
function annotationCaptured(owner: SyntaxNode, annotation: SyntaxNode): boolean {
  if (!owner.childForFieldName('name')?.childForFieldName('bound_identifier')) return false;
  const type = annotation.firstNamedChild;
  if (type?.type === 'optional_type') return isArrayOrNamedType(type.firstNamedChild);
  return isArrayOrNamedType(type);
}

function hasCapturedPropertyType(owner: SyntaxNode): boolean {
  if (owner.type !== 'property_declaration') return false;
  const annotation = owner.namedChildren.find((child) => child.type === 'type_annotation');
  if (annotation) return annotationCaptured(owner, annotation);
  // A call is typed by the query only when it names its callee bare (`f()`,
  // `try f()`, `await f()`); a member callee (`h.make()`, `try h.make()`) keeps
  // the lexical binding below so it cannot inherit the outer parameter type.
  const call = unwrapEffects(owner.childForFieldName('value'));
  return call?.type === 'call_expression' && call.firstNamedChild?.type === 'simple_identifier';
}

function addLexicalBinding(
  out: CaptureMatch[],
  regions: Set<string>,
  region: BindingRegion,
  identifier: SyntaxNode,
  owner: SyntaxNode,
  parameter: ParameterInfo,
  scope: BindingScope,
): void {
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
  // Its existing annotation or constructor capture lands in the continuation.
  if (hasCapturedPropertyType(owner)) return;
  const { tag, type } = bindingValue(identifier, owner, parameter, scope);
  const anchor = { ...range, endLine: range.startLine, endCol: range.startCol };
  out.push({
    [tag]: { name: tag, text: '', range: anchor },
    '@type-binding.name': syntheticCapture('@type-binding.name', identifier, parameter.name),
    '@type-binding.type': syntheticCapture('@type-binding.type', identifier, type),
  });
}

export function nestedParameterBindings(
  body: SyntaxNode,
  parameters: readonly ParameterInfo[],
): CaptureMatch[] {
  const arrays = new Map(parameters.filter((p) => p.type?.startsWith('[')).map((p) => [p.name, p]));
  if (!arrays.size) return [];
  const out: CaptureMatch[] = [];
  const regions = new Set<string>();
  const scope = { body, parameters };
  for (const identifier of body.descendantsOfType('simple_identifier')) {
    const parameter = arrays.get(identifier.text);
    if (!parameter || !declaredName(identifier)) continue;
    const owner = boundRegion(identifier);
    if (!owner) continue;
    const shadow = shadowOf(owner, body, parameter.name);
    // A local hides the parameter, but a later pattern may read a different
    // source. writtenTypeOf checks the local only if that source names it.
    if (shadow && shadow.type !== 'property_declaration') continue;
    for (const region of visibleRegions(owner, identifier)) {
      addLexicalBinding(out, regions, region, identifier, owner, parameter, scope);
    }
  }
  return out;
}
