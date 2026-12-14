/** Lexical binders inside a function that captures a parameter.
 * The loop/pattern/closure variable exists only after its initializer and
 * only inside its body. In particular it cannot change the parameter seen
 * by a sibling nested function. */
import type { CaptureMatch } from 'gitnexus-shared';
import {
  mentionsSwiftTypeParameter,
  swiftArraySpelling,
  swiftElementProjection,
  swiftOptionalSpelling,
} from './array-spelling.js';
import {
  conditionBindingType,
  conditionInitializer,
  precedingSwiftDeclaration,
  swiftInitializerType,
  swiftElementClosureCallee,
  swiftSwitchBindingType,
  swiftWrittenBinding,
} from './binding-initializer.js';
import {
  BINDERS,
  boundRegion,
  declaredName,
  conditionBinderOf,
  headerBinds,
  isSameNameOptionalBinding,
} from './condition-binders.js';
import type { ParameterInfo } from '../../method-types.js';
import { derivedPatternType } from './pattern-binding-type.js';
import { canonicalName } from './identifiers.js';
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

function insideGuardFailure(node: SyntaxNode, site: SyntaxNode): boolean {
  if (node.type !== 'guard_statement') return false;
  const failure = node.children.find((child) => child.type === 'else');
  return failure !== undefined && site.startIndex >= failure.endIndex;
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
    const preceding = precedingSwiftDeclaration(node, name);
    if (preceding) return preceding;
    // A stored local takes effect after its initializer, including closures in it.
    if (
      node.type !== 'property_declaration' &&
      !insideGuardFailure(node, owner) &&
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
  readonly genericNames: ReadonlySet<string>;
}

/** The type written for `name` where `owner` reads it: a parameter, or an
 * annotated local declared before `owner`. Anything else is unknown. */
function writtenTypeOf(name: string, owner: SyntaxNode, scope: BindingScope): string | undefined {
  const shadow = shadowOf(owner, scope.body, name);
  if (!shadow) {
    // The written spelling keeps a qualifier (`Holder.K`) that `type` has dropped.
    const parameter = scope.parameters.find((p) => p.name === name);
    return parameter && parameterCollection(parameter);
  }
  if (
    shadow.type === 'lambda_literal' ||
    shadow.type === 'for_statement' ||
    CONDITIONAL_BINDERS.has(shadow.type)
  )
    return swiftWrittenBinding(owner, name)?.type?.text;
  return annotatedLocalType(shadow, owner, name, scope);
}

function visibleFactoryFile(local: SyntaxNode, name: string): SyntaxNode | undefined {
  let root = local;
  while (root.parent) {
    root = root.parent;
    // A local function can be referenced before its declaration.
    if (
      root.type === 'statements' &&
      root.namedChildren.some(
        (child) =>
          child.type === 'function_declaration' && child.childForFieldName('name')?.text === name,
      )
    )
      return undefined;
  }
  if (root.type !== 'source_file' || shadowOf(local, root, name)) return undefined;
  return root;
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
  if (scope.parameters.some((p) => p.name === name)) return undefined;
  const root = visibleFactoryFile(local, name);
  if (!root) return undefined;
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
  if (swiftElementProjection(type)) {
    return { tag: '@type-binding.pattern', type: '?', spelling: type };
  }
  const array = swiftArraySpelling(type);
  const head = array?.optionalHead ?? array?.arrayHead;
  return head
    ? { tag: '@type-binding.pattern', type: head, spelling: type }
    : { tag: '@type-binding.pattern', type };
}

function initializerBinding(value: SyntaxNode): LexicalType {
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
  // Preserve the spelling until the workspace can rule out an Optional alias.
  if (optional?.optionalHead)
    return { tag: '@type-binding.pattern', type: '?', spelling: collection };
  return patternType(optional?.wrapped ?? '?');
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

function lambdaAnnotation(identifier: SyntaxNode): SyntaxNode | undefined {
  const parent = identifier.parent;
  if (parent?.type !== 'lambda_parameter') return undefined;
  // The grammar labels both the identifier and its annotation as `name`.
  return (
    parent
      .childrenForFieldName('name')
      .find((child) => child.startIndex > identifier.endIndex && child.isNamed) ??
    parent.childForFieldName('type') ??
    undefined
  );
}

/** A direct assignment takes the type of its initializer. The scope extractor
 * follows an alias through enclosing scopes, including inside captured functions. */
function bindingValue(
  identifier: SyntaxNode,
  owner: SyntaxNode,
  parameter: ParameterInfo,
  scope: BindingScope,
): LexicalType | undefined {
  const annotation = lambdaAnnotation(identifier);
  if (annotation) return patternType(annotation.text);
  const value = assignedValue(identifier, owner);
  if (value && !owner.namedChildren.some((child) => child.type === 'type_annotation')) {
    if (value.type === 'simple_identifier' && value.text === identifier.text)
      return patternType(writtenTypeOf(parameter.name, owner, scope) ?? '?');
    return initializerBinding(value);
  }
  if (isSameNameOptionalBinding(identifier))
    return unwrappedBinding(writtenTypeOf(parameter.name, owner, scope) ?? '?');
  // Otherwise the variable takes the type of the expression it is matched
  // against: the same-named parameter only when that is the expression.
  const derived = derivedPatternType(owner, identifier, (name) =>
    boundEarlier(owner, identifier, name) ? undefined : writtenTypeOf(name, owner, scope),
  );
  if (derived) return patternType(derived);
  const initializer = conditionInitializer(identifier);
  const alias = conditionalAlias(owner, identifier, initializer);
  if (alias) return alias;
  // A bare call is captured separately in each successful binding region.
  if (initializer && !initializer.annotation && optionalBindingCallee(initializer.value))
    return undefined;
  if (
    initializer?.annotation ||
    initializer?.value.type === 'as_expression' ||
    initializer?.value.type === 'tuple_expression'
  )
    return patternType(conditionBindingType(identifier)?.text ?? '?');
  const payload = somePayloadBinding(identifier, owner);
  if (payload) return payload;
  const subject = owner.type === 'switch_entry' && swiftSwitchBindingType(owner, identifier.text);
  return patternType(subject ? subject.text : '?');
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

/** Follow nested try/await wrappers only to a bare callee. A member call
 * such as obj.make() cannot supply obj as the constructor name. */
export function optionalBindingCallee(value: SyntaxNode): SyntaxNode | null {
  const call = unwrapEffects(value);
  if (call?.type !== 'call_expression') return null;
  const callee = call.firstNamedChild;
  return callee?.type === 'simple_identifier' ? callee : null;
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

/** Keep the call in the initializer's scope, but store its result in the new
 * declaration's scope. This includes nested locals hiding an earlier local. */
export function swiftResultAnchor(
  property: SyntaxNode,
  name: string,
  regions: Set<string>,
  out: CaptureMatch[],
) {
  const region = bindingRegion(property);
  if (!region || !swiftWrittenBinding(property, name)) return undefined;
  const local = !regions.has(`${property.endIndex}:${region.end.endIndex}`);
  const range = scopedBindingAnchor(out, regions, region);
  if (local && !hasCapturedPropertyType(property)) {
    out.push({
      '@type-binding.pattern': { name: '@type-binding.pattern', text: '', range },
      '@type-binding.name': { name: '@type-binding.name', text: name, range },
      '@type-binding.type': { name: '@type-binding.type', text: '?', range },
    });
  }
  return range;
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
  const anchor = scopedBindingAnchor(out, regions, region);
  // Its existing annotation or constructor capture lands in the continuation.
  if (hasCapturedPropertyType(owner)) return;
  const value = bindingValue(identifier, owner, parameter, scope);
  if (!value) return;
  // A generic payload is opaque, but still hides the outer value.
  const generic = mentionsSwiftTypeParameter(value.spelling ?? value.type, scope.genericNames);
  pushBinding(out, anchor, identifier, parameter.name, generic ? patternType('?') : value);
}

function pushBinding(
  out: CaptureMatch[],
  anchor: ReturnType<typeof scopedBindingAnchor>,
  identifier: SyntaxNode,
  name: string,
  value: LexicalType,
): void {
  const { tag, type, spelling } = value;
  out.push({
    [tag]: { name: tag, text: '', range: anchor },
    '@type-binding.name': syntheticCapture('@type-binding.name', identifier, name),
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

function conditionalAlias(
  owner: SyntaxNode,
  identifier: SyntaxNode,
  init: ReturnType<typeof conditionInitializer>,
): LexicalType | undefined {
  if (
    !init ||
    init.annotation ||
    init.value.type !== 'simple_identifier' ||
    init.value.text === identifier.text
  )
    return undefined;
  const earlier = conditionBinderOf(init.value, init.value.text);
  const source = earlier && conditionInitializer(earlier);
  if (source && !source.annotation && optionalBindingCallee(source.value))
    return { tag: '@type-binding.alias', type: init.value.text };
  const type = derivedPatternType(
    owner,
    identifier,
    (name) => swiftWrittenBinding(init.value, name)?.type?.text,
  );
  return type ? patternType(type) : undefined;
}

/** A pattern can introduce a fresh name or reuse a local. Read the subject
 * where it is evaluated, outside the loop, case or catch that declares the name. */
function addPatternBinding(
  out: CaptureMatch[],
  regions: Set<string>,
  identifier: SyntaxNode,
  owner: SyntaxNode,
  genericNames: ReadonlySet<string>,
) {
  const loopOrCatch = owner.type === 'for_statement' || owner.type === 'catch_block';
  const closure =
    owner.type === 'lambda_literal' &&
    identifier.parent?.type === 'lambda_parameter' &&
    swiftElementClosureCallee(owner)?.childForFieldName('suffix')?.childForFieldName('suffix')
      ?.text === 'forEach';
  if (
    !loopOrCatch &&
    !closure &&
    owner.type !== 'switch_entry' &&
    !CONDITIONAL_BINDERS.has(owner.type)
  )
    return;
  const type = CONDITIONAL_BINDERS.has(owner.type)
    ? undefined
    : (lambdaAnnotation(identifier)?.text ??
      derivedPatternType(
        owner,
        identifier,
        (name) => swiftWrittenBinding(owner, name)?.type?.text,
      ));
  const value = type
    ? patternType(type)
    : conditionalAlias(owner, identifier, conditionInitializer(identifier));
  const name = canonicalName(identifier.text);
  const known = value && !mentionsSwiftTypeParameter(value.spelling ?? value.type, genericNames);
  // An opaque loop element or caught error still hides a local of the same name.
  if (!known && (!loopOrCatch || !swiftWrittenBinding(owner, name))) return;
  for (const region of visibleRegions(owner, identifier)) {
    const anchor = scopedBindingAnchor(out, regions, region);
    pushBinding(out, anchor, identifier, name, known ? value : patternType('?'));
  }
}

function insideBody(owner: SyntaxNode, body: SyntaxNode) {
  for (let node = owner.parent; node; node = node.parent) {
    if (node.id === body.id) return true;
    if (node.type === 'function_body') return false;
  }
  return false;
}

/** A declaration in the continuation of a guard or local binding can
 * introduce another shadow. Keep a nested condition's own initializer
 * outside the new local's scope. */
function canBindParameter(owner: SyntaxNode, shadow: SyntaxNode | undefined): boolean {
  if (!shadow || shadow.type === 'property_declaration' || shadow.type === 'guard_statement')
    return true;
  return owner.type === 'property_declaration' && CONDITIONAL_BINDERS.has(shadow.type);
}

export function nestedParameterBindings(
  body: SyntaxNode,
  parameters: readonly ParameterInfo[],
  genericNames: ReadonlySet<string>,
  regions: Set<string>,
): CaptureMatch[] {
  // Each lexical redeclaration takes effect only inside its visible region.
  const parametersByName = new Map(parameters.map((p) => [canonicalName(p.name), p]));
  const out: CaptureMatch[] = [];
  const scope = { body, parameters, genericNames };
  for (const identifier of body.descendantsOfType('simple_identifier')) {
    if (!declaredName(identifier)) continue;
    const owner = boundRegion(identifier);
    if (!owner) continue;
    const key = 'binding:' + identifier.id;
    const parameter = parametersByName.get(canonicalName(identifier.text));
    if (!parameter || !canBindParameter(owner, shadowOf(owner, body, parameter.name))) {
      if (!regions.has(key) && insideBody(owner, body))
        addPatternBinding(out, regions, identifier, owner, genericNames);
      continue;
    }
    regions.add(key);
    for (const region of visibleRegions(owner, identifier)) {
      addLexicalBinding(out, regions, region, identifier, owner, parameter, scope);
    }
  }
  return out;
}
