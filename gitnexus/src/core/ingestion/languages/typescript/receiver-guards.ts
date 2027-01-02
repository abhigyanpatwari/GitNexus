import type { Range, ScopeId, TypeRef } from 'gitnexus-shared';
import type { ScopeResolutionIndexes } from '../../model/scope-resolution-indexes.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import type { ParamAccessGuard } from './module-kind.js';
import { singleReturnExpression } from './default-factory.js';
import {
  canonicalTypeScriptName,
  constAssertionOperand,
  literalMethodName,
  qualifiedHeritageName,
  unwrapLiteral,
} from './identifiers.js';

type Test =
  | { kind: 'instanceof'; type: TypeRef; whenPresent?: 'null' | 'undefined' }
  | { kind: 'presence'; key: string }
  | { kind: 'tag'; key: string; value: string; samePrimitive?: boolean; tuple?: TupleTag }
  | {
      kind: 'predicate';
      name: string;
      scope: ScopeId;
      position: Range;
      argument: number;
      assertion?: true;
    };
type TupleTag = { name: string; alias: string };
export type Guard = { test: Test; negate: boolean; slot?: number };
export const MAX_TESTS_PER_RECEIVER = 32;
type Tests = Guard[] | null | undefined;
type TupleUnion = { key: string; arms: { tag: string; type: string }[] };

/** A copied value can have its own later guard. Retain the earlier evidence
 * and the per-use bound even across a long series of copies. */
export function combineGuardTests(saved: Tests, current: Tests) {
  if (saved === undefined || current === null) return current;
  if (current === undefined || saved === null) return saved;
  return saved.length + current.length <= MAX_TESTS_PER_RECEIVER ? [...saved, ...current] : null;
}

/** Keys use source positions, never names shared by unrelated declarations. */
export interface ReceiverGuards {
  /** A directly guarded field access maps to the position of its tested constructor. */
  directInstanceAccess?: Record<string, string>;
  /** The receiver itself was checked for nullishness at this property access. */
  optionalAccess?: Record<string, ParamAccessGuard>;
  /** True for an instance test, otherwise the value(s) written on all continuing paths. */
  instanceAccess?: Record<string, ParamAccessGuard | 'nullish'>;
  /** An optional parameter may be absent even when its written type excludes undefined. */
  optionalParameters?: Record<string, true>;
  /** A nullable parameter can need a guard even when it is required. */
  nullableParameters?: true;
  /** Checking the slot in t.x?.[0] does not establish that t is present. */
  indexedAccess?: Record<string, { base: ParamAccessGuard | false; field: boolean; key?: string }>;
  tags?: Record<string, string>;
  /** Null denotes a definite write without a usable instance. */
  assignments?: Record<string, (TypeRef & { construction?: Range }) | null>;
  aliases?: Record<string, readonly string[] | TupleUnion>;
  predicates?: Record<
    string,
    { target: string; argument: number; inferred?: true; assertion?: true }
  >;
  /** A null entry blocks partial narrowing after the per-use guard budget is exhausted. */
  uses?: Record<string, Guard[] | null>;
}

export function assignmentAt(
  guards: ReceiverGuards | undefined,
  name: Range | undefined,
  binding: TypeRef | undefined,
  file: string,
  indexes: ScopeResolutionIndexes,
) {
  const assignments = guards?.assignments;
  if (!assignments || !name) return;
  const value = assignments[name.startLine + ':' + name.startCol];
  if (value !== undefined) return value;
  const copy = binding?.bindingRange;
  if (copy && indexes.scopeTree.getScope(binding.declaredAtScope)?.filePath === file)
    return assignments[copy.startLine + ':' + copy.startCol];
}

export function positionOf(node: SyntaxNode) {
  const { row, column } = node.startPosition;
  return row + 1 + ':' + column;
}

// A nullish member cannot own a discriminant or supply an invoked method.
function consumeNonOwnerArm(
  arm: SyntaxNode,
  nullish: 'skip' | 'keep' | undefined,
  names: string[],
) {
  if (arm.type === 'comment') return true;
  if (!nullish || arm.type !== 'literal_type') return false;
  const kind = arm.firstNamedChild?.type;
  if (kind !== 'null' && kind !== 'undefined') return false;
  if (nullish === 'keep') names.push(kind);
  return true;
}

// Only the assignment path resolves these types in their declaration scopes.
export function namedReceiverArm(arm: SyntaxNode, assigned: boolean) {
  if (arm.type === 'type_identifier') return true;
  return (
    assigned &&
    (arm.type === 'generic_type' || arm.type === 'nested_type_identifier') &&
    !arm.hasError &&
    arm.endIndex - arm.startIndex <= 4096
  );
}

export function namedUnion(
  annotation: SyntaxNode | undefined,
  includePrimitives = false,
  nullish?: 'skip' | 'keep',
  assigned = false,
): string[] | undefined {
  // Primitive evidence is serialized at each use. Leave oversized annotations unresolved.
  if (includePrimitives && annotation && annotation.endIndex - annotation.startIndex > 4096) return;
  if (annotation?.type !== 'union_type') return undefined;
  const names: string[] = [];
  const pending = [annotation];
  for (let arm = pending.pop(); arm; arm = pending.pop()) {
    if (consumeNonOwnerArm(arm, nullish, names)) continue;
    if (namedReceiverArm(arm, assigned)) names.push(canonicalTypeScriptName(arm.text));
    else if (arm.type === 'union_type' || (includePrimitives && arm.type === 'parenthesized_type'))
      pending.push(...arm.namedChildren.reverse());
    else if (includePrimitives && (arm.type === 'literal_type' || arm.type === 'predefined_type'))
      names.push(arm.text);
    else return undefined;
  }
  if (includePrimitives && names.length > 64) return;
  return names;
}

function tagValue(node: SyntaxNode | null): string | undefined {
  node = unwrapLiteral(node);
  if (!node) return;
  if (node.type === 'true' || node.type === 'false') return 'b' + node.type;
  const literal = literalMethodName(node);
  if (literal === undefined) return;
  // Property-key conversion alone would equate the string "1" and number 1.
  if (node.type === 'string' || node.type === 'template_string') return 's' + literal;
  // In -(1n), the bigint suffix belongs to the grouped numeric operand.
  if (node.type === 'unary_expression') node = unwrapLiteral(node.childForFieldName('argument'));
  if (node?.type !== 'number') return;
  return (node.text.endsWith('n') ? 'i' : 'n') + literal;
}

function recordTag(facts: ReceiverGuards, property: SyntaxNode) {
  const parameter = property.type === 'required_parameter';
  if (
    !parameter &&
    property.type !== 'public_field_definition' &&
    property.type !== 'property_signature'
  )
    return;
  const name = property.childForFieldName(parameter ? 'pattern' : 'name');
  if (name?.type !== (parameter ? 'identifier' : 'property_identifier')) return;
  const annotation = property.childForFieldName('type')?.lastNamedChild;
  // A readonly parameter default widens. Only a literal annotation fixes its value.
  if ((annotation || parameter) && annotation?.type !== 'literal_type') return;
  const tokens = property.children;
  if (tokens.some((child) => child.type === 'static' || child.type === '?')) return;
  const initial = unwrapLiteral(property.childForFieldName('value'));
  const asserted = constAssertionOperand(initial);
  if (!annotation && !asserted && !tokens.some((child) => child.type === 'readonly')) return;
  const tag = tagValue(annotation ? annotation.firstNamedChild : (asserted ?? initial));
  const container = property.parent?.parent;
  const owner = parameter ? container?.parent?.parent : container;
  if (tag === undefined || !owner) return;
  facts.tags ??= {};
  facts.tags[positionOf(owner) + ':' + canonicalTypeScriptName(name.text)] = tag;
}

function tupleSlot(node: SyntaxNode) {
  if (node.type !== 'required_parameter') return node;
  if (node.childForFieldName('name')?.type === 'identifier')
    return node.childForFieldName('type')?.lastNamedChild;
}

function appendTupleArm(part: SyntaxNode, arms: TupleUnion['arms'], key?: string) {
  if (part.type !== 'tuple_type' || part.namedChildCount !== 2) return;
  const first = tupleSlot(part.firstNamedChild);
  const second = tupleSlot(part.lastNamedChild);
  const index = first?.type === 'literal_type' ? '0' : '1';
  if (key !== undefined && key !== index) return;
  const tag = index === '0' ? first : second;
  const payload = index === '0' ? second : first;
  if (tag?.type !== 'literal_type' || payload?.type !== 'type_identifier') return;
  const literal = tagValue(tag.firstNamedChild);
  if (literal === undefined) return;
  arms.push({ tag: literal, type: canonicalTypeScriptName(payload.text) });
  return index;
}

/** A pair has one literal discriminant and one named payload. Optional,
 * variable-length or differently ordered arms cannot prove the correlation. */
function tupleUnion(node: SyntaxNode): TupleUnion | undefined {
  const pending = [node];
  const arms: TupleUnion['arms'] = [];
  let key: string | undefined;
  for (const part of pending) {
    if (part.isExtra) continue;
    if (
      part.type === 'union_type' ||
      part.type === 'readonly_type' ||
      part.type === 'parenthesized_type'
    ) {
      if (pending.length + part.namedChildCount > 96) return;
      pending.push(...part.namedChildren);
      continue;
    }
    key = appendTupleArm(part, arms, key);
    if (key === undefined) return;
  }
  if (arms.length >= 2) return { key, arms };
}

/** A single return of the parameter's own instanceof test is a type
 * predicate. A contextual signature may instead prescribe boolean. */
function inferredInstanceofPredicate(fn: SyntaxNode): string | undefined {
  const body = fn.childForFieldName('body');
  const test = body?.type === 'statement_block' ? singleReturnExpression(fn) : body;
  if (
    test?.type !== 'binary_expression' ||
    test.childForFieldName('operator')?.type !== 'instanceof'
  )
    return;
  if (fn.type === 'arrow_function') {
    const declaration = fn.parent;
    if (
      declaration?.type !== 'variable_declarator' ||
      declaration.childForFieldName('type') ||
      declaration.parent?.childForFieldName('kind')?.type !== 'const'
    )
      return;
  } else if (fn.type !== 'function_declaration') return;
  if (
    fn.childForFieldName('type_parameters') ||
    fn.children.some((token) => token.type === 'async')
  )
    return;
  const parameters = fn.childForFieldName('parameters')?.namedChildren.filter((p) => !p.isExtra);
  if (parameters?.length !== 1) return;
  const parameter = parameters[0];
  const type = parameter.childForFieldName('type')?.lastNamedChild?.type;
  const name = parameter.childForFieldName('pattern');
  const value = test.childForFieldName('left');
  const target = test.childForFieldName('right');
  if (
    parameter.type !== 'required_parameter' ||
    parameter.childForFieldName('value') ||
    (type !== 'type_identifier' && type !== 'generic_type') ||
    name?.type !== 'identifier' ||
    value?.type !== 'identifier' ||
    target?.type !== 'identifier'
  )
    return;
  const binding = canonicalTypeScriptName(name.text);
  const constructor = canonicalTypeScriptName(target.text);
  if (binding === canonicalTypeScriptName(value.text) && binding !== constructor)
    return constructor;
}

function recordUnionAlias(facts: ReceiverGuards, alias: SyntaxNode) {
  if (alias.childForFieldName('type_parameters')) return;
  const value = alias.childForFieldName('value');
  if (value?.type !== 'union_type' && value?.type !== 'readonly_type') return;
  const union = namedUnion(value, false, 'keep') ?? tupleUnion(value);
  if (!union) return;
  facts.aliases ??= {};
  facts.aliases[positionOf(alias)] = union;
}

export function recordGuardDeclaration(facts: ReceiverGuards, nodes: Record<string, SyntaxNode>) {
  const parameter = nodes['@type-binding.parameter'];
  if (parameter?.type === 'optional_parameter') {
    facts.optionalParameters ??= {};
    facts.optionalParameters[positionOf(parameter)] = true;
  }
  if (parameter && nodes['@type-binding.type']?.type === 'union_type')
    facts.nullableParameters = true;
  const alias = nodes['@declaration.type_alias'];
  if (alias) recordUnionAlias(facts, alias);
  const property = nodes['@declaration.property'];
  if (property) recordTag(facts, property);
  const method = nodes['@declaration.method'];
  if (method && nodes['@declaration.name']?.type === 'computed_property_name') {
    const result = method.childForFieldName('return_type');
    if (result?.type === 'type_predicate_annotation') recordPredicate(facts, method, result);
  }
  const signature = nodes['@scope.function'];
  const fn = signature?.type === 'function_type' ? signature : nodes['@declaration.function'];
  if (!fn) return;
  const result = fn.childForFieldName('return_type');
  if (!result) {
    const target = inferredInstanceofPredicate(fn);
    if (target) {
      facts.predicates ??= {};
      facts.predicates[positionOf(fn)] = { target, argument: 0, inferred: true };
    }
    return;
  }
  recordPredicate(facts, fn, result);
}

function recordPredicate(facts: ReceiverGuards, fn: SyntaxNode, result: SyntaxNode) {
  // A function type uses a bare return node after =>. Declarations wrap
  // the same predicate or assertion in a colon annotation.
  const value =
    result.type === 'type_predicate_annotation' || result.type === 'asserts_annotation'
      ? result.lastNamedChild
      : result;
  const assertion = value?.type === 'asserts';
  const predicate = assertion ? value.lastNamedChild : value;
  if (
    predicate?.type !== 'type_predicate' ||
    (!assertion && fn.childForFieldName('type_parameters'))
  )
    return;
  const target = predicate?.childForFieldName('type');
  const name = predicate?.childForFieldName('name');
  if (!target || name?.type !== 'identifier') return;
  const targetName =
    target.type === 'type_identifier'
      ? canonicalTypeScriptName(target.text)
      : qualifiedHeritageName(target);
  if (!targetName && !assertion) return;
  const parameters = fn.childForFieldName('parameters')?.namedChildren;
  if (!parameters) return;
  const parameter = canonicalTypeScriptName(name.text);
  const argument = parameters
    .filter((p) => !p.isExtra && p.childForFieldName('pattern')?.type !== 'this')
    .findIndex((p) => {
      const pattern = p.childForFieldName('pattern');
      return pattern?.type === 'identifier' && canonicalTypeScriptName(pattern.text) === parameter;
    });
  if (argument < 0) return;
  facts.predicates ??= {};
  facts.predicates[positionOf(fn)] = {
    target: targetName ?? (target.type === 'literal_type' ? target.text : '<unknown>'),
    argument,
    ...(assertion && { assertion: true }),
  };
}

export function tagTest(
  member: SyntaxNode,
  literal?: SyntaxNode | null,
  loose = false,
  destructuredKey?: SyntaxNode,
) {
  const receiver = destructuredKey ? member : member.childForFieldName('object');
  if (receiver?.type !== 'identifier') return;
  const property =
    destructuredKey ?? member.childForFieldName('property') ?? member.childForFieldName('index');
  if (!property) return;
  const key =
    destructuredKey || property.type === 'property_identifier'
      ? canonicalTypeScriptName(property.text)
      : literalMethodName(property);
  if (key === undefined) return;
  // A bare property can narrow a union of boolean literal types.
  const value = literal === undefined ? 'btrue' : tagValue(literal);
  if (value === undefined) return;
  const test: Test = { kind: 'tag', key, value, samePrimitive: loose || literal === undefined };
  const pattern = destructuredKey?.parent;
  if (pattern?.type === 'array_pattern') {
    const declaration =
      pattern.parent?.type === 'rest_pattern' ? pattern.parent.parent : pattern.parent;
    const alias =
      declaration?.childForFieldName('type')?.lastNamedChild ??
      declaration?.childForFieldName('value');
    if (alias?.type !== 'type_identifier' && alias?.type !== 'identifier') return;
    test.tuple = { name: key, alias: canonicalTypeScriptName(alias.text) };
    test.key = property.startIndex < receiver.startIndex ? '0' : '1';
  }
  return { name: canonicalTypeScriptName(receiver.text), type: property, test };
}

export function guardUseKey(use: SyntaxNode) {
  const property =
    use.type === 'variable_declarator'
      ? use
      : (use.childForFieldName('property') ?? use.childForFieldName('index'));
  return property && positionOf(property);
}

/** Preserve only the tested key and binding until the module graph is linked. */
export function recordGuardedUse(
  facts: ReceiverGuards,
  use: SyntaxNode,
  test: Test | null,
  negate = false,
  position = guardUseKey(use),
) {
  if (!position) return;
  facts.uses ??= {};
  if (facts.uses[position] === null) return;
  if (!test) {
    facts.uses[position] = null;
    return;
  }
  const guard: Guard = { test, negate };
  const receiver = use.childForFieldName('object');
  // The lexical pass already pairs each selected member with its guard
  // up to the first write, including subsequent uses in the same block.
  if (
    test.kind === 'instanceof' &&
    !negate &&
    (receiver?.type === 'member_expression' || receiver?.type === 'subscript_expression')
  ) {
    facts.instanceAccess ??= {};
    facts.instanceAccess[position] = true;
    facts.optionalAccess ??= {};
    facts.optionalAccess[position] = true;
  }
  // An instanceof test names the selected value itself, not the tuple containing it.
  if (test.kind !== 'instanceof' && receiver?.type === 'subscript_expression') {
    const key = literalMethodName(receiver.childForFieldName('index'));
    if (key !== '0' && key !== '1') return;
    guard.slot = Number(key);
  }
  facts.uses[position] ??= [];
  facts.uses[position].push(guard);
}
