/** Statement reachability and assignment paths for JavaScript and TypeScript.
 * Callers supply source-ordered writes to one lexical binding and execution scope.
 * An unproved path yields no evidence for overload or receiver selection. */
import { outerParenthesizedExpression, type SyntaxNode } from '../../utils/ast-helpers.js';
import type { ArgumentGuard } from './argument-evidence.js';
import { singleReturnExpression } from './default-factory.js';
import {
  canonicalTypeScriptName,
  isValueIdentifier,
  numericLiteralValue,
  primitiveInitializerType,
} from './identifiers.js';

type WriteRegion = { readonly consequence: SyntaxNode };

// Neither operator exposes its operand. A call in the operand still runs.
export function discardedOperand(parent: SyntaxNode | null | undefined) {
  if (parent?.type !== 'unary_expression') return;
  const op = parent.firstChild?.type;
  if (op === 'void' || op === 'typeof') return parent;
}

// Only wrappers that always evaluate the call, or its own initializer,
// can establish the order of a receiver write in the enclosing block.
export function invocationSite(call: SyntaxNode) {
  call = outerParenthesizedExpression(call);
  const unary = discardedOperand(call.parent);
  if (unary) call = outerParenthesizedExpression(unary);
  const declaration = call.parent;
  if (
    declaration?.type === 'variable_declarator' &&
    declaration.childForFieldName('value')?.id === call.id
  )
    return declaration;
  return call;
}

export function invocationStatement(site: SyntaxNode) {
  const statement = site.parent;
  if (statement?.type === 'expression_statement') return statement;
  if (
    site.type === 'variable_declarator' &&
    site.childForFieldName('name')?.type === 'identifier' &&
    statement?.namedChildCount === 1 &&
    (statement.type === 'lexical_declaration' || statement.type === 'variable_declaration')
  )
    return statement;
}

export function unwrapWriteTarget(
  target: SyntaxNode | null,
  allowAssertions = true,
): SyntaxNode | null {
  while (
    target?.type === 'parenthesized_expression' ||
    (allowAssertions &&
      (target?.type === 'non_null_expression' ||
        target?.type === 'as_expression' ||
        target?.type === 'satisfies_expression' ||
        target?.type === 'type_assertion'))
  ) {
    target =
      target.namedChildren.find(
        (child) => child.type !== 'comment' && child.type !== 'type_arguments',
      ) ?? null;
  }
  return target;
}

/** Binding patterns, not arbitrary descendants: object keys and default RHSs do not bind. */
export function boundNames(node: SyntaxNode | null): SyntaxNode[] {
  return assignmentTargets(node);
}

export function assignmentTargets(
  node: SyntaxNode | null,
  kind: 'binding' | 'write' = 'binding',
  members?: SyntaxNode[],
): SyntaxNode[] {
  const names: SyntaxNode[] = [];
  const pending = [node];
  while (pending.length) {
    const next = pending.pop();
    const current = kind === 'write' && next ? unwrapWriteTarget(next) : next;
    if (!current) continue;
    switch (current.type) {
      case 'member_expression':
      case 'subscript_expression':
        members?.push(current);
        break;
      case 'identifier':
      case 'undefined': // Both grammars use this node for a parameter named undefined.
      case 'type_identifier':
      case 'shorthand_property_identifier_pattern':
        names.push(current);
        break;
      case 'required_parameter':
      case 'optional_parameter':
        pending.push(current.childForFieldName('pattern'));
        break;
      case 'pair_pattern':
        pending.push(current.childForFieldName('value'));
        break;
      case 'assignment_pattern':
      case 'object_assignment_pattern':
        pending.push(current.childForFieldName('left'));
        break;
      case 'rest_pattern':
        pending.push(current.namedChildren.find((child) => !child.isExtra) ?? null);
        break;
      case 'object_pattern':
      case 'array_pattern':
      case 'formal_parameters': {
        const children = current.namedChildren;
        for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]);
        break;
      }
    }
  }
  return names;
}

export function firstWriteIndex(writes: readonly SyntaxNode[], start: number): number {
  let low = 0;
  let high = writes.length;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (writes[mid].startIndex < start) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function containsNode(outer: SyntaxNode, inner: SyntaxNode): boolean {
  return outer.startIndex <= inner.startIndex && inner.endIndex <= outer.endIndex;
}

function branchContainsUse(parent: SyntaxNode, use: SyntaxNode, operator?: string) {
  const yes = parent.childForFieldName('consequence');
  const no = parent.childForFieldName('alternative');
  return (
    (operator !== '||' && !!yes && containsNode(yes, use)) ||
    (operator !== '&&' && !!no && containsNode(no, use))
  );
}

/** A true conjunction (or a false disjunction) evaluated every operand. */
function conditionProvesWrite(write: SyntaxNode, use: SyntaxNode): boolean {
  let operand = write;
  let operator: string | undefined;
  for (let parent = operand.parent; parent; parent = parent.parent) {
    if (parent.type === 'if_statement' || parent.type === 'ternary_expression') {
      return (
        parent.childForFieldName('condition')?.id === operand.id &&
        branchContainsUse(parent, use, operator)
      );
    }
    if (parent.type === 'parenthesized_expression') {
      operand = parent;
      continue;
    }
    if (parent.type !== 'binary_expression') return false;
    const op = parent.childForFieldName('operator')?.type;
    if ((op !== '&&' && op !== '||') || (operator && operator !== op)) return false;
    const right = parent.childForFieldName('right');
    if (right && right.id !== operand.id && containsNode(right, use)) return true;
    operator = op;
    operand = parent;
  }
  return false;
}

/** The RHS has executed on every path to the use inside this statement list. */
export function reachesUse(write: SyntaxNode, use: SyntaxNode): boolean {
  if (write.endIndex > use.startIndex) return false;
  for (let parent = write.parent; parent; parent = parent.parent) {
    switch (parent.type) {
      case 'sequence_expression':
      case 'statement_block':
        if (containsNode(parent, use)) return true;
        break;
      case 'expression_statement':
      case 'parenthesized_expression':
        break;
      case 'binary_expression':
      case 'if_statement':
      case 'ternary_expression':
        return conditionProvesWrite(write, use);
      default:
        return false;
    }
  }
  return false;
}

export function crossesLoopWrite(
  use: SyntaxNode,
  write: SyntaxNode,
  writes: readonly SyntaxNode[],
  guard: WriteRegion,
): boolean {
  for (
    let ancestor = use.parent;
    ancestor && ancestor.id !== guard.consequence.id;
    ancestor = ancestor.parent
  ) {
    if (
      !['for_statement', 'for_in_statement', 'while_statement', 'do_statement'].includes(
        ancestor.type,
      ) ||
      containsNode(ancestor, write)
    )
      continue;
    const first = writes[firstWriteIndex(writes, ancestor.startIndex)];
    if (first && containsNode(ancestor, first)) return true;
  }
  return false;
}

export function receiverAssignmentKind(
  use: SyntaxNode,
  write: SyntaxNode,
  writes: readonly SyntaxNode[],
  guard: WriteRegion,
): 'iteration' | 'assignment' | undefined {
  if (crossesLoopWrite(use, write, writes, guard)) return;
  const iteration =
    write.type === 'for_in_statement' &&
    write.childForFieldName('operator')?.type === 'of' &&
    write.childForFieldName('body');
  if (
    iteration
      ? !containsNode(iteration, use)
      : write.type !== 'assignment_expression' || !reachesUse(write, use)
  )
    return;
  if (!isValueIdentifier(unwrapWriteTarget(write.childForFieldName('left'), false))) return;
  return iteration ? 'iteration' : 'assignment';
}

/** The traversal appends writes in source order. Looking back from each
 * use must not rescan later assignments to the same parameter. */
export function latestWrite(writes: readonly SyntaxNode[], use: SyntaxNode) {
  return writes[firstWriteIndex(writes, use.startIndex) - 1];
}

/** Match direct writes in a branch. Nested decisions require their own proof. */
export function argumentBranch(write: SyntaxNode) {
  if (write.type !== 'assignment_expression' || !isValueIdentifier(write.childForFieldName('left')))
    return;
  return expressionBranch(write);
}

export function expressionBranch(write: SyntaxNode) {
  let branch = write.parent;
  if (branch?.type !== 'expression_statement') return;
  if (branch.parent?.type === 'statement_block') branch = branch.parent;
  const parent = branch.parent;
  const alternate = parent?.type === 'else_clause';
  const statement = alternate ? parent.parent : parent;
  if (statement?.type !== 'if_statement') return;
  const other = statement.childForFieldName(alternate ? 'consequence' : 'alternative');
  return { statement, alternate, branch, opposite: alternate ? other : other?.lastNamedChild };
}

export function inertDeclaration(
  statement: SyntaxNode,
  source: string,
  receiver?: string,
  binding?: SyntaxNode,
): boolean {
  const kind = statement.childForFieldName('kind')?.type;
  if (
    kind !== 'let' &&
    kind !== 'const' &&
    !(receiver && statement.type === 'variable_declaration')
  )
    return false;
  return statement.namedChildren.every((item) => {
    if (item.isExtra || item.id === binding?.id) return true;
    const name = item.childForFieldName('name');
    if (name?.type !== 'identifier') return false;
    const declared = canonicalTypeScriptName(name.text);
    if (declared === source || declared === receiver) return false;
    const value = item.childForFieldName('value');
    if (value?.type === 'identifier') return receiver === canonicalTypeScriptName(value.text);
    return !value || ['string', 'number', 'true', 'false', 'null'].includes(value.type);
  });
}

export function previousWriteStatement(node: SyntaxNode) {
  let previous = node.previousNamedSibling;
  while (previous?.isExtra) previous = previous.previousNamedSibling;
  return previous;
}

export function nextStatement(node: SyntaxNode) {
  let next = node.nextNamedSibling;
  while (next?.isExtra) next = next.nextNamedSibling;
  return next;
}

export function conditionName(condition: SyntaxNode | null) {
  const raw = unwrapWriteTarget(condition);
  const negated = raw?.type === 'unary_expression' && raw.firstChild?.type === '!';
  const test = negated ? unwrapWriteTarget(raw.childForFieldName('argument')) : raw;
  if (test?.type !== 'identifier') return;
  const name = canonicalTypeScriptName(test.text);
  return { name, negated };
}

export function immediateMemberAlias(declaration: SyntaxNode, receiver: string, value: SyntaxNode) {
  if (declaration.type !== 'lexical_declaration' || declaration.namedChildCount !== 1) return;
  const binding = declaration.firstNamedChild;
  const alias = binding?.childForFieldName('name');
  if (alias?.type !== 'identifier' || value.type !== 'identifier') return;
  const name = canonicalTypeScriptName(alias.text);
  if (name === receiver) return;
  const source = unwrapWriteTarget(binding?.childForFieldName('value') ?? null);
  if (source?.type !== 'identifier') return;
  return canonicalTypeScriptName(value.text) === name ? source : value;
}

type MemberFields = ReadonlyMap<string, SyntaxNode>;
type FieldsOf = (literal: SyntaxNode) => MemberFields | undefined;

export function priorMemberBinding(node: SyntaxNode) {
  const statement = previousWriteStatement(node);
  if (statement?.type !== 'lexical_declaration' || statement.namedChildCount !== 1) return;
  const binding = statement.firstNamedChild;
  const id = binding?.childForFieldName('name');
  const value = binding?.childForFieldName('value');
  if (id?.type === 'identifier' && value)
    return { statement, name: canonicalTypeScriptName(id.text), value };
}

// No initializer or computed name may execute code that changes the
// preceding object before its first guarded write.
export function passiveFields(fields: MemberFields) {
  for (const field of fields.values()) {
    if (field.type === 'shorthand_property_identifier') continue;
    if (
      field.type === 'method_definition' &&
      field.childForFieldName('name')?.type === 'property_identifier'
    )
      continue;
    if (field.childForFieldName('key')?.type !== 'property_identifier') return false;
    // Allocating a function leaves its body and parameter defaults deferred.
    const value = unwrapWriteTarget(field.childForFieldName('value'))?.type;
    if (value !== 'identifier' && value !== 'arrow_function' && value !== 'function_expression')
      return false;
  }
  return true;
}

// A spread evaluates a getter once. Only a bare return with no other
// work exposes the same lexical value as a data initializer.
function copiedMemberFields(
  source: NonNullable<ReturnType<typeof priorMemberBinding>>,
  fieldsOf: FieldsOf,
  write?: SyntaxNode | null,
) {
  const initial = fieldsOf(source.value);
  if (!initial || !passiveFields(initial)) return;
  const fields = new Map(initial);
  for (const [key, field] of fields) {
    if (field.firstChild?.type === 'set') return;
    if (field.firstChild?.type !== 'get') continue;
    const value = singleReturnExpression(field);
    if (
      write ||
      value?.type !== 'identifier' ||
      canonicalTypeScriptName(value.text) === 'arguments'
    )
      return;
    fields.set(key, value);
  }
  if (!write) return fields;
  const member = write.childForFieldName('left');
  const receiver = member?.childForFieldName('object');
  const key = member?.childForFieldName('property');
  const value = write.childForFieldName('right');
  if (
    write.type !== 'assignment_expression' ||
    receiver?.type !== 'identifier' ||
    canonicalTypeScriptName(receiver.text) !== source.name ||
    key?.type !== 'property_identifier' ||
    value?.type !== 'identifier'
  )
    return;
  const name = canonicalTypeScriptName(key.text);
  if (fields.has(name)) return fields.set(name, value);
}

// Only the fresh spread and its alias share subsequent stores. Keep
// the original field nodes for matching reads, never the source owner.
export function initialSpreadFields(object: SyntaxNode, fieldsOf: FieldsOf) {
  const spread = object.firstNamedChild;
  const id = spread?.firstNamedChild;
  const statement = object.parent?.parent;
  if (
    spread?.type !== 'spread_element' ||
    id?.type !== 'identifier' ||
    statement?.type !== 'lexical_declaration' ||
    statement.namedChildCount !== 1
  )
    return;
  const previous = previousWriteStatement(statement);
  const write = previous?.type === 'expression_statement' ? previous.firstNamedChild : undefined;
  const source = priorMemberBinding(write?.parent ?? statement);
  if (source?.value.type !== 'object' || source.name !== canonicalTypeScriptName(id.text)) return;
  const fields = copiedMemberFields(source, fieldsOf, write);
  if (!fields) return;
  for (let pair = spread.nextNamedSibling; pair; pair = pair.nextNamedSibling) {
    if (pair.isExtra) continue;
    const key = pair.childForFieldName('key');
    if (
      key?.type !== 'property_identifier' ||
      pair.childForFieldName('value')?.type !== 'identifier'
    )
      return;
    const name = canonicalTypeScriptName(key.text);
    if (name === '__proto__') return;
    fields.set(name, pair);
  }
  return fields;
}

// Bypass only the immutable declaration selected by this exact condition.
// Its initializer must not invoke code or create a second receiver.
function guardedStart(node: SyntaxNode, condition: SyntaxNode) {
  const test = unwrapWriteTarget(condition);
  if (!isValueIdentifier(test)) return node;
  const local = priorMemberBinding(node);
  if (
    local?.name === canonicalTypeScriptName(test.text) &&
    local.statement.firstChild?.type === 'const' &&
    inertOperand(local.value)
  )
    return local.statement;
  return node;
}

function guardedBindings(node: SyntaxNode, flag: string | undefined, fieldsOf: FieldsOf) {
  const last = priorMemberBinding(node);
  if (!last || last.name === flag) return;
  const prior = priorMemberBinding(last.statement);
  const owners = new Map<string, MemberFields>();
  if (last.value.type === 'object') {
    const fields = fieldsOf(last.value);
    if (!fields?.size) return;
    owners.set(last.name, fields);
    if (prior?.value.type !== 'object' || !passiveFields(fields)) return { owners };
  } else if (
    !flag ||
    prior?.value.type !== 'object' ||
    !inertDeclaration(last.statement, flag, prior.name)
  )
    return;
  if (prior.name === flag) return { owners };
  const own = fieldsOf(prior.value);
  const fields =
    own ??
    (last.value.type === 'identifier' ? initialSpreadFields(prior.value, fieldsOf) : undefined);
  if (!fields?.size) return owners.size ? { owners } : undefined;
  owners.set(prior.name, fields);
  if (last.value.type === 'identifier') owners.set(last.name, fields);
  return { owners, spread: !own, constant: last.value.type === 'string' ? last : undefined };
}

// An ordinary single slot has one initializer to evaluate. Extra fields,
// computed names, spreads and getters can expose other writes or calls.
export function memberInitializer(value: SyntaxNode | null) {
  value = unwrapWriteTarget(value);
  if (value?.type !== 'object' && value?.type !== 'array') return value;
  if (value.namedChildCount !== 1) return;
  const entry = value.firstNamedChild;
  if (value.type === 'array') return unwrapWriteTarget(entry);
  if (entry?.type === 'pair' && entry.childForFieldName('key')?.type === 'property_identifier')
    return unwrapWriteTarget(entry.childForFieldName('value'));
}

function counterValue(node: SyntaxNode | null) {
  const value = node?.type === 'number' ? numericLiteralValue(node.text) : undefined;
  if (typeof value === 'number' && Math.abs(value) <= Number.MAX_SAFE_INTEGER) return value;
}

function localCounter(node: SyntaxNode) {
  const initial = node.childForFieldName('initializer');
  if (initial?.firstChild?.type !== 'let' || initial.namedChildCount !== 1) return;
  const binding = initial.firstNamedChild;
  const name = binding?.childForFieldName('name');
  const start = counterValue(binding?.childForFieldName('value') ?? null);
  if (name?.type !== 'identifier' || start === undefined) return;
  const test = unwrapWriteTarget(node.childForFieldName('condition'));
  const step = node.childForFieldName('increment');
  if (test?.type !== 'binary_expression' || step?.type !== 'update_expression') return;
  const matches = (id: SyntaxNode | null) => id?.type === 'identifier' && id.text === name.text;
  if (!matches(test.childForFieldName('left')) || !matches(step.childForFieldName('argument')))
    return;
  const op = test.childForFieldName('operator')?.type;
  const update = step.childForFieldName('operator')?.type;
  if (op === '<' || op === '<=') {
    if (update !== '++') return;
  } else if ((op !== '>' && op !== '>=') || update !== '--') return;
  const bound = unwrapWriteTarget(test.childForFieldName('right'));
  if (bound) return { name: canonicalTypeScriptName(name.text), start, op, bound };
}

function entersCounter(
  counter: NonNullable<ReturnType<typeof localCounter>>,
  bound: SyntaxNode | null,
) {
  const limit = counterValue(bound);
  if (limit === undefined) return;
  const { start, op } = counter;
  if (op === '<') return start < limit;
  if (op === '<=') return start <= limit;
  if (op === '>') return start > limit;
  return start >= limit;
}

function fixedOperand(node: SyntaxNode, counter: string, singleIndex?: SyntaxNode) {
  if (node.type === 'identifier') return canonicalTypeScriptName(node.text) !== counter;
  if (node.type !== 'member_expression' && node.type !== 'subscript_expression') return false;
  const base = node.childForFieldName('object');
  if (base?.type !== 'identifier' || canonicalTypeScriptName(base.text) === counter) return false;
  const key = node.childForFieldName('index');
  return (
    !key ||
    key.type === 'string' ||
    (key.type === 'identifier' &&
      (key.id === singleIndex?.id || canonicalTypeScriptName(key.text) !== counter))
  );
}

/** A counter used as a key hides an outer constant with the same name.
 * Only the first trip has a known key when the next test fails. */
function singleCounterKey(counter: NonNullable<ReturnType<typeof localCounter>>, left: SyntaxNode) {
  const key = left.childForFieldName('index');
  if (key?.type !== 'identifier' || canonicalTypeScriptName(key.text) !== counter.name) return;
  const start = counter.start + (counter.op.startsWith('<') ? 1 : -1);
  if (entersCounter({ ...counter, start }, counter.bound) === false) return key;
}

function conditionalStep(node: SyntaxNode) {
  if (node.type !== 'if_statement') return { action: node };
  if (node.childForFieldName('alternative')) return;
  const guard = unwrapWriteTarget(node.childForFieldName('condition'));
  const branch = node.childForFieldName('consequence');
  const action = branch && singleBranch(branch);
  if (guard && action) return { guard, action };
}

function transfers(step: ReturnType<typeof conditionalStep>) {
  const action = step?.action;
  return (
    action &&
    (action.type === 'break_statement' || action.type === 'continue_statement') &&
    !action.childForFieldName('label')
  );
}

function singleLoopStore(body: SyntaxNode) {
  const steps =
    body.type === 'statement_block' ? body.namedChildren.filter((s) => !s.isExtra) : [body];
  if (!steps.length || steps.length > 2) return;
  const first = conditionalStep(steps[0]);
  const second = steps[1] && conditionalStep(steps[1]);
  if (!first || (steps.length === 2 && !second)) return;
  const skip = transfers(first);
  if (second && !skip && !transfers(second)) return;
  const store = skip ? second : first;
  if (store?.action.type !== 'expression_statement' || (skip && store.guard)) return;
  // A test after the store cannot skip it. Evaluating arbitrary expressions
  // there could still mutate the receiver.
  if (!skip && second?.guard && !conditionName(second.guard)) return;
  return loopAction(store.action, skip ? first.guard : store.guard, !!skip);
}

function loopAction(statement: SyntaxNode, guard: SyntaxNode | undefined, skip: boolean) {
  if (guard && guard.type !== 'true' && guard.type !== 'false') {
    if (conditionName(guard)) return { statement, guard, taken: true };
    return;
  }
  return { statement, taken: skip ? guard?.type === 'false' : guard?.type !== 'false' };
}

function countedAction(loop: SyntaxNode) {
  const counter = localCounter(loop);
  const body = loop.childForFieldName('body');
  if (!counter || !body) return;
  const step = singleLoopStore(body);
  if (!step) return;
  const { bound } = counter;
  const test = bound.childForFieldName('condition');
  const yes = entersCounter(counter, test ? bound.childForFieldName('consequence') : bound);
  const no = test ? entersCounter(counter, bound.childForFieldName('alternative')) : yes;
  if (yes === undefined || no === undefined || (test && !conditionName(test))) return;
  if (test && (step.guard || conditionName(test)?.name === counter.name)) return;
  if (step.guard && conditionName(step.guard)?.name === counter.name) return;
  const taken = step.taken && (yes || no);
  const guard = taken && yes !== no ? test : step.guard;
  return { statement: step.statement, counter, taken, guard: taken ? guard : undefined };
}

/** Repeating one data store leaves its value in place. A fresh counter
 * cannot double as its receiver, key, source or controlling parameter. */
export function countedMemberStore(loop: SyntaxNode) {
  const action = countedAction(loop);
  if (!action) return;
  const { counter, statement, taken, guard } = action;
  const write = statement.firstNamedChild;
  if (write?.type !== 'assignment_expression') return;
  const left = write.childForFieldName('left');
  const right = write.childForFieldName('right');
  if (!left || left.type === 'identifier' || !right) return;
  const index = singleCounterKey(counter, left);
  if (!fixedOperand(left, counter.name, index) || !fixedOperand(right, counter.name)) return;
  const key = index && taken && !guard ? { id: index.id, name: String(counter.start) } : undefined;
  return { statement, taken, guard, key };
}

// A caller may replay only idempotent stores with stable receiver and
// operands. This identifies the path, without assuming anything about
// the method body or the truth of a parameter test.
export function guardedWriterCall(call: SyntaxNode, block: number) {
  const parent = call.parent;
  if (
    parent?.type === 'binary_expression' &&
    parent.childForFieldName('right')?.id === call.id &&
    parent.childForFieldName('operator')?.type === '&&' &&
    parent.parent?.type === 'expression_statement' &&
    parent.parent.parent?.id === block
  ) {
    const guard = parent.childForFieldName('left');
    if (guard) return { taken: true, guard };
  }
  if (parent?.type !== 'expression_statement') return;
  const branch = expressionBranch(call);
  if (branch && (branch.opposite || singleBranch(branch.branch)?.id !== parent.id)) return;
  const step = branch?.statement ?? parent;
  if (branch && step.parent?.id === block) {
    const guard = unwrapWriteTarget(step.childForFieldName('condition'));
    if (guard) return { taken: true, guard };
  }
  const loop = step.parent?.type === 'statement_block' ? step.parent.parent : step.parent;
  if (loop?.type !== 'for_statement' || loop.parent?.id !== block) return;
  const action = countedAction(loop);
  const target = call.childForFieldName('function');
  if (action?.statement.id === parent.id && target && fixedOperand(target, action.counter.name))
    return { taken: action.taken, guard: action.guard };
}

/** Only the single guarded store executes conditionally. Neither sibling
 * statements nor a second guard may change the incoming field. */
export function conditionalMemberStore(write: SyntaxNode) {
  const statement = write.parent;
  if (statement?.type !== 'expression_statement') return;
  const branch = expressionBranch(write);
  if (branch && (branch.opposite || singleBranch(branch.branch)?.id !== statement.id)) return;
  const outer = branch?.statement ?? statement;
  const step = outer.parent?.type === 'statement_block' ? outer.parent : outer;
  const loop = step.parent;
  if (loop?.type !== 'for_statement') {
    const guard = branch?.statement.childForFieldName('condition');
    if (guard) return { guard, parent: outer.parent, loop: false };
    return;
  }
  const store = countedMemberStore(loop);
  if (!store?.taken || store.statement.id !== statement.id) return;
  if (store.guard) return { guard: store.guard, parent: loop.parent, loop: true };
  if (loop.parent?.type !== 'if_statement' || loop.parent.childForFieldName('alternative')) return;
  const guard = loop.parent.childForFieldName('condition');
  if (guard) return { guard, parent: loop.parent.parent, loop: true };
}

// A fresh loop counter shadows an outer parameter even in the first test.
// Later trips can see a different counter, so keep it out of body guards.
function counterTest(guard: SyntaxNode | null, name: string, start: number) {
  if (guard?.type === 'true' || guard?.type === 'false') return guard.type === 'true';
  const parameter = conditionName(guard);
  if (parameter?.name === name) return Boolean(start) !== parameter.negated;
  return parameter;
}

// The body must pass the same checks as an ordinary block. Named data
// stores repeat unchanged, so their reachability depends on the first test.
function countedEntry(
  node: SyntaxNode,
  owners: ReadonlyMap<string, MemberFields>,
  constant?: string,
) {
  const counter = localCounter(node);
  const body = node.childForFieldName('body');
  if (!counter || !body || owners.has(counter.name) || counter.name === constant) return;
  const { bound, start } = counter;
  const guard = bound.childForFieldName('condition');
  const yes = entersCounter(counter, guard ? bound.childForFieldName('consequence') : bound);
  const no = guard ? entersCounter(counter, bound.childForFieldName('alternative')) : yes;
  if (yes === undefined || no === undefined) return;
  const selected = counterTest(guard, counter.name, start);
  if (typeof selected === 'boolean') {
    const entered = selected ? yes : no;
    return { body, guard: null, paths: entered ? 3 : 0 };
  }
  const truth = selected?.negated ? 2 : 1;
  return {
    body,
    guard,
    parameter: selected?.name,
    paths: (yes ? truth : 0) | (no ? 3 ^ truth : 0),
  };
}

function nextMemberStatement(node: SyntaxNode) {
  let next = nextStatement(node);
  while (next?.type === 'empty_statement') next = nextStatement(next);
  return next;
}

function inertOperand(value: SyntaxNode | null) {
  return (
    !!value && ['identifier', 'null', 'true', 'false', 'string', 'number'].includes(value.type)
  );
}

// An optional element access evaluates its key only on the non-nullish
// path. Only fresh arrays with inert entries prove that path here.
function indexedArray(value: SyntaxNode | null, field: SyntaxNode | null) {
  value = unwrapWriteTarget(value);
  if (field) {
    const pair = value?.firstNamedChild;
    if (
      value?.type !== 'object' ||
      value.namedChildCount !== 1 ||
      pair?.type !== 'pair' ||
      pair.childForFieldName('key')?.text !== field.text
    )
      return false;
    value = unwrapWriteTarget(pair.childForFieldName('value'));
  }
  if (value?.type !== 'array') return false;
  for (const item of value.namedChildren) if (!item.isExtra && !inertOperand(item)) return false;
  return true;
}

function indexedActivation(value: SyntaxNode, field: SyntaxNode | null) {
  if (value.type !== 'ternary_expression') return;
  const condition = value.childForFieldName('condition');
  const flag = conditionName(condition);
  if (!flag) return;
  const yes = unwrapWriteTarget(value.childForFieldName('consequence'));
  const no = unwrapWriteTarget(value.childForFieldName('alternative'));
  const taken = indexedArray(yes, field);
  const alternate = indexedArray(no, field);
  if (!taken && !alternate) return;
  if (taken && alternate) return { flag: flag.name, paths: 3, absent: undefined };
  const absent = taken ? no : yes;
  const voidNumber =
    absent?.type === 'unary_expression' &&
    absent.firstChild?.type === 'void' &&
    absent.childForFieldName('argument')?.type === 'number';
  if (!voidNumber && absent?.type !== 'null' && absent?.type !== 'undefined') return;
  return { flag: flag.name, paths: taken === flag.negated ? 2 : 1, absent };
}

function indexedReceiver(access: SyntaxNode) {
  const object = unwrapWriteTarget(access.childForFieldName('object'));
  if (access.childForFieldName('optional_chain')) return { object, field: null };
  if (object?.type !== 'member_expression' || !object.childForFieldName('optional_chain')) return;
  const field = object.childForFieldName('property');
  if (field?.type === 'property_identifier')
    return { object: unwrapWriteTarget(object.childForFieldName('object')), field };
}

function keyAssignment(expression: SyntaxNode, write: SyntaxNode) {
  if (write.type !== 'assignment_expression') return;
  const left = expression.firstNamedChild;
  if (!left || unwrapWriteTarget(left)?.id !== write.id) return;
  if (expression.type === 'member_expression')
    return expression.childForFieldName('property')?.text === 'length';
  return (
    expression.type === 'sequence_expression' &&
    expression.namedChildCount === 2 &&
    expression.lastNamedChild?.type === 'number'
  );
}

// If a parameter changes between storing the array and reading it, the
// array still reflects the first test. Replay only a simple reassignment.
function indexedOrigin(statement: SyntaxNode, object: SyntaxNode) {
  if (object.type !== 'identifier') return { start: statement, value: object };
  const name = canonicalTypeScriptName(object.text);
  const immediate = priorMemberBinding(statement);
  if (immediate?.name === name && immediate.value.type !== 'identifier')
    return { start: immediate.statement, value: immediate.value };
  const change = immediate?.statement ?? previousWriteStatement(statement);
  if (!change) return;
  const prior = priorMemberBinding(change);
  if (!prior) return;
  if (immediate?.name === name && canonicalTypeScriptName(immediate.value.text) === prior.name)
    return { start: prior.statement, value: prior.value };
  if (prior.name !== name || (!immediate && change.type !== 'expression_statement')) return;
  return { start: prior.statement, value: prior.value, change };
}

function indexedChoice(
  test: NonNullable<ReturnType<typeof indexedActivation>>,
  start: SyntaxNode,
  field: SyntaxNode | null,
  change?: SyntaxNode,
) {
  if (test.absent?.type === 'undefined') {
    const prior = priorMemberBinding(start);
    if (prior?.name === 'undefined' && indexedArray(prior.value, field))
      return { ...test, start: prior.statement, change, paths: 3, absent: undefined };
  }
  const assignment = change?.firstNamedChild;
  const name = start.firstNamedChild?.childForFieldName('name');
  const target = assignment?.childForFieldName('left');
  if (
    assignment?.type === 'assignment_expression' &&
    name &&
    target?.type === 'identifier' &&
    canonicalTypeScriptName(target.text) === canonicalTypeScriptName(name.text)
  ) {
    if (indexedArray(assignment.childForFieldName('right'), field))
      return { ...test, start, paths: 3 };
    return;
  }
  return { ...test, start, change };
}

function indexedInput(
  statement: SyntaxNode,
  receiver: NonNullable<ReturnType<typeof indexedReceiver>>,
) {
  const origin = receiver.object && indexedOrigin(statement, receiver.object);
  if (!origin) return;
  const { start, value, change } = origin;
  const test = indexedActivation(value, receiver.field);
  if (test) return indexedChoice(test, start, receiver.field, change);
  if (!indexedArray(value, receiver.field) || change) return;
  // Reading a different, definitely present array always evaluates the
  // key, regardless of which arm initialized a preceding optional array.
  const prior = priorMemberBinding(start);
  const choice = prior && indexedActivation(prior.value, null);
  if (choice && prior) return { ...choice, start: prior.statement, paths: 3 };
  const next = nextMemberStatement(statement);
  const flag = next?.type === 'if_statement' && conditionName(next.childForFieldName('condition'));
  return { flag: flag ? flag.name : undefined, start, paths: 3, absent: undefined };
}

export function optionalKeyStore(expression: SyntaxNode, write: SyntaxNode) {
  const key = outerParenthesizedExpression(expression);
  const access = key.parent;
  if (
    access?.type !== 'subscript_expression' ||
    access.childForFieldName('index')?.id !== key.id ||
    !keyAssignment(expression, write)
  )
    return;
  const receiver = indexedReceiver(access);
  const statement = invocationStatement(invocationSite(access));
  if (!receiver || !statement) return;
  const test = indexedInput(statement, receiver);
  if (test) return { ...test, statement, write };
}

/** Track data stores through an enclosed statement or adjacent tests of one binding.
 * Calls, accessors, dynamic keys and unrelated conditions stop the proof.
 * The caller checks the parameter and the fresh literal's lexical owner. */
export function guardedMemberStores(
  node: SyntaxNode,
  control:
    | string
    | {
        condition: SyntaxNode;
        taken: boolean;
        flag?: string;
        change?: SyntaxNode;
        beforeAllocation?: SyntaxNode;
        followingWriteId?: number;
        adjacent?: { condition: SyntaxNode; taken: boolean };
      }
    | undefined,
  fieldsOf: FieldsOf,
  literalMemberSlot: (
    target: SyntaxNode | null,
    constant?: { name: string; value: SyntaxNode },
  ) => { receiver: SyntaxNode; property: SyntaxNode; name: string; key: string } | undefined,
  indexed?: { write: SyntaxNode; paths: number; statement: SyntaxNode; change?: SyntaxNode },
) {
  type Entry = {
    slot: NonNullable<ReturnType<typeof literalMemberSlot>>;
    write: SyntaxNode;
    paths: number;
    choice?: { value: SyntaxNode; selected: SyntaxNode };
  };
  const fixed = typeof control === 'object' ? control : undefined;
  const flag = typeof control === 'string' ? control : fixed?.flag;
  const adjacent = fixed?.adjacent;
  const start = fixed ? guardedStart(fixed.change ?? node, fixed.condition) : node;
  const bindings = guardedBindings(start, flag, fieldsOf);
  if (!bindings) return;
  const { owners, constant, spread } = bindings;
  if (fixed?.beforeAllocation)
    for (const fields of owners.values()) if (!passiveFields(fields)) return;
  const loop =
    node.type === 'for_statement' ? countedEntry(node, owners, constant?.name) : undefined;
  const tested = flag ?? loop?.parameter;
  let exited = 0;
  // Aliases share a field node. Two objects with the same key do not.
  const writes = new Map<SyntaxNode, Entry[]>();
  // Bit one denotes an initially truthy parameter, bit two a falsy
  // one. A reassignment can make the next test constant on either path.
  const both = 3;
  let truth = 1;
  function predicate(expression: SyntaxNode | null) {
    if (fixed && expression?.id === fixed.condition.id) return fixed.taken ? both : 0;
    if (adjacent && expression?.id === adjacent.condition.id) return adjacent.taken ? both : 0;
    if (expression?.type === 'true') return both;
    if (expression?.type === 'false') return 0;
    const guard = conditionName(expression);
    if (tested && guard?.name === tested) return guard.negated ? both ^ truth : truth;
  }
  function input(value: SyntaxNode, paths: number) {
    if (value.type === 'identifier') return value;
    if (value.type !== 'ternary_expression') return;
    const test = predicate(value.childForFieldName('condition'));
    if (test === undefined || ((test & paths) !== 0 && (test & paths) !== paths)) return;
    const selected = unwrapWriteTarget(
      value.childForFieldName(test & paths ? 'consequence' : 'alternative'),
    );
    if (selected?.type === 'identifier') return selected;
  }
  function dataMember(node: SyntaxNode | null) {
    const slot = literalMemberSlot(node, constant);
    if (!slot) return;
    const field = owners.get(slot.name)?.get(slot.key);
    if (field && !['get', 'set'].includes(field.firstChild?.type ?? '')) return { ...slot, field };
  }
  function store(write: SyntaxNode, paths: number) {
    paths &= ~exited;
    const slot = dataMember(write.childForFieldName('left'));
    if (!slot) return false;
    const value = unwrapWriteTarget(write.childForFieldName('right'));
    if (dataMember(value)?.field === slot.field) return true;
    const previous = write.parent && previousWriteStatement(write.parent);
    const selected =
      value &&
      ((previous && immediateMemberAlias(previous, slot.name, value)) ?? input(value, paths));
    if (!selected) return false;
    const entries = writes.get(slot.field) ?? [];
    entries.push({
      slot,
      write,
      paths,
      choice: value === selected ? undefined : { value, selected },
    });
    writes.set(slot.field, entries);
    return true;
  }
  function logicalStore(node: SyntaxNode, paths: number) {
    const test = predicate(node.childForFieldName('left'));
    const op = node.childForFieldName('operator')?.type;
    if (test === undefined || (op !== '&&' && op !== '||')) return false;
    const value = unwrapWriteTarget(node.childForFieldName('right'));
    return (
      value?.type === 'assignment_expression' && store(value, paths & (op === '&&' ? test : ~test))
    );
  }
  // The preceding store read the alias at its initializer. An assignment
  // to that local at block exit cannot change the already stored function.
  function terminalAliasWrite(statement: SyntaxNode, name: string, value: SyntaxNode | null) {
    if (value?.type !== 'identifier' || nextStatement(statement)) return false;
    const prior = previousWriteStatement(statement);
    if (prior?.type !== 'expression_statement') return false;
    const local = priorMemberBinding(prior);
    return local?.name === name && local.statement.firstChild?.type === 'let';
  }
  function assignment(statement: SyntaxNode, paths: number) {
    const write = unwrapWriteTarget(statement.firstNamedChild);
    if (write?.type === 'binary_expression') return logicalStore(write, paths);
    if (write?.type === 'unary_expression' && write.firstChild?.type === 'void')
      return !!dataMember(write.childForFieldName('argument'));
    if (write?.type !== 'assignment_expression') return false;
    const left = unwrapWriteTarget(write.childForFieldName('left'));
    if (left?.type !== 'identifier') return store(write, paths);
    const name = canonicalTypeScriptName(left.text);
    const right = unwrapWriteTarget(write.childForFieldName('right'));
    if (name !== flag) return terminalAliasWrite(statement, name, right);
    const bits = predicate(right);
    if (bits === undefined) return false;
    truth = (truth & ~paths) | (bits & paths);
    return true;
  }
  function initializerArm(branch: SyntaxNode | null, paths: number) {
    const operand = unwrapWriteTarget(branch);
    if ((operand?.type === 'array' || operand?.type === 'object') && !operand.namedChildCount)
      return true;
    const value = memberInitializer(operand);
    if (value?.type === 'assignment_expression') return store(value, paths);
    if (value?.type !== 'sequence_expression') return inertOperand(value ?? null);
    const last = value.lastNamedChild;
    if (!last || !inertOperand(unwrapWriteTarget(last))) return false;
    for (
      let part = value.firstNamedChild;
      part && part.id !== last.id;
      part = part.nextNamedSibling
    ) {
      if (part.isExtra) continue;
      const write = unwrapWriteTarget(part);
      if (write?.type !== 'assignment_expression')
        return value.namedChildCount === 2 && inertOperand(write);
      if (!store(write, paths)) return false;
    }
    return true;
  }
  function initializerStore(source: SyntaxNode | null, paths: number) {
    const value = memberInitializer(source);
    if (value?.type === 'assignment_expression') return store(value, paths);
    if (value?.type === 'binary_expression') return logicalStore(value, paths);
    if (value?.type !== 'ternary_expression') return false;
    const test = predicate(value.childForFieldName('condition'));
    return (
      test !== undefined &&
      initializerArm(value.childForFieldName('consequence'), paths & test) &&
      initializerArm(value.childForFieldName('alternative'), paths & ~test)
    );
  }
  function localBinding(statement: SyntaxNode, paths: number) {
    const local = statement.firstNamedChild;
    const id = local?.childForFieldName('name');
    if (!local || statement.namedChildCount !== 1 || id?.type !== 'identifier') return;
    const localName = canonicalTypeScriptName(id.text);
    const value = local.childForFieldName('value');
    if (localName !== tested) {
      if (owners.has(localName) || localName === constant?.name) return;
      if (value?.type === 'identifier' || initializerStore(value, paths)) return 'alias';
    } else if (value?.type === 'true' || value?.type === 'false') return value.type;
  }
  function block(body: SyntaxNode, paths: number, depth: number) {
    const outer = truth;
    let shadow = false;
    for (const statement of body.namedChildren) {
      if (statement.type !== 'lexical_declaration') {
        if (!arm(statement, paths, depth)) return false;
        continue;
      }
      const local = localBinding(statement, paths);
      if (!local) return false;
      if (local === 'alias') continue;
      shadow = true;
      truth = local === 'true' ? both : 0;
    }
    if (shadow) truth = outer;
    return true;
  }
  function arm(statement: SyntaxNode | null | undefined, paths: number, depth: number): boolean {
    if (!statement || statement.isExtra || statement.type === 'empty_statement') return true;
    // A transfer to the enclosing loop skips subsequent stores on just
    // those paths. Continue makes the same choice on each proven trip.
    if (
      loop &&
      (statement.type === 'break_statement' || statement.type === 'continue_statement') &&
      !statement.childForFieldName('label')
    ) {
      exited |= paths;
      return true;
    }
    if (statement.type === 'expression_statement') return assignment(statement, paths);
    if (statement.type === 'lexical_declaration') return localBinding(statement, paths) === 'alias';
    if (depth === 0) return false;
    if (statement.type === 'statement_block') return block(statement, paths, depth - 1);
    if (statement.type !== 'if_statement') return false;
    const test = predicate(statement.childForFieldName('condition'));
    if (test === undefined) return false;
    return (
      arm(statement.childForFieldName('consequence'), paths & test, depth - 1) &&
      arm(statement.childForFieldName('alternative')?.lastNamedChild, paths & ~test, depth - 1)
    );
  }
  // An outer test and one nested decision, each with a block. Deeper
  // control flow needs a separate proof of all paths reaching the call.
  const depth = 4;
  function initialArm() {
    if (node.type === 'for_statement' && !loop) return false;
    if (fixed?.beforeAllocation && !arm(fixed.beforeAllocation, both, depth)) return false;
    const change = indexed?.change ?? fixed?.change;
    if (change?.type === 'lexical_declaration') {
      if (!dataMember(change.firstNamedChild?.childForFieldName('value') ?? null)) return false;
    } else if (change && !arm(change, both, depth)) return false;
    const test = fixed && unwrapWriteTarget(fixed.condition);
    if (test?.type === 'sequence_expression' && !initializerArm(test, both)) return false;
    if (!indexed) return arm(loop?.body ?? node, loop?.paths ?? both, depth);
    return store(indexed.write, indexed.paths);
  }
  // Only join adjacent branches when their condition is known.
  function finalArm() {
    let next = nextMemberStatement(indexed?.statement ?? node);
    if (
      flag &&
      next &&
      (next.type === 'expression_statement' || next.id === fixed?.followingWriteId) &&
      nextStatement(next)?.type === 'if_statement'
    ) {
      if (!arm(next, both, depth)) return;
      next = nextMemberStatement(next);
    }
    if ((flag || adjacent) && next?.type === 'if_statement') {
      if (!arm(next, both, depth)) return;
      next = nextMemberStatement(next);
    }
    if (writes.size) return { writes, next, dataMember, spread, guard: loop?.guard };
  }
  if (initialArm()) return finalArm();
}

/** The caller has established that both paths use the same lexical
 * scope. Check all three identities before joining their assignments. */
export function matchesMemberStore(
  statement: SyntaxNode | null | undefined,
  name: string,
  key: string,
  source: string,
  keyOf: (node: SyntaxNode | null) => string | null | undefined,
) {
  if (statement?.type !== 'expression_statement') return false;
  const write = statement.firstNamedChild;
  if (write?.type !== 'assignment_expression') return false;
  const left = write.childForFieldName('left');
  const receiver = left?.childForFieldName('object');
  const right = unwrapWriteTarget(write.childForFieldName('right'));
  return (
    receiver?.type === 'identifier' &&
    canonicalTypeScriptName(receiver.text) === name &&
    keyOf(left?.childForFieldName('property') ?? left?.childForFieldName('index') ?? null) ===
      key &&
    right?.type === 'identifier' &&
    canonicalTypeScriptName(right.text) === source
  );
}

export interface ArgumentPaths {
  /** No reachable predecessor. The compiler uses the declared type at this site. */
  unreachable?: true;
  prior?: SyntaxNode;
  written?: SyntaxNode;
  earlier?: SyntaxNode;
  retained?: ArgumentGuard;
}

export function logicalChain(expression: SyntaxNode, operator: string) {
  let chain = expression;
  let parent = outerParenthesizedExpression(chain).parent;
  while (
    parent?.type === 'binary_expression' &&
    parent.childForFieldName('operator')?.type === operator &&
    unwrapWriteTarget(parent.childForFieldName('left'), false)?.id === chain.id
  ) {
    chain = parent;
    parent = outerParenthesizedExpression(chain).parent;
  }
  return { chain, parent };
}

export function logicalWrite(write: SyntaxNode) {
  if (isValueIdentifier(write.childForFieldName('left'))) return guardedAssignment(write);
}

export function guardedAssignment(write: SyntaxNode) {
  const compound = write.type === 'augmented_assignment_expression';
  const expression = compound ? write : outerParenthesizedExpression(write).parent;
  if (!expression || (!compound && expression.type !== 'binary_expression')) return;
  const operator = expression.childForFieldName('operator')?.type;
  if (!operator || !['||', '&&', '??', '||=', '&&=', '??='].includes(operator)) return;
  if (!compound && unwrapWriteTarget(expression.childForFieldName('right'), false)?.id !== write.id)
    return;
  const test = unwrapWriteTarget(expression.childForFieldName('left'), false);
  if (test) return { test, operator, expression };
}

const loopTypes = new Set(['while_statement', 'do_statement', 'for_statement', 'for_in_statement']);

function reachesTransfer(parent: SyntaxNode, child: SyntaxNode) {
  if (
    ['statement_block', 'else_clause', 'try_statement', 'finally_clause', 'catch_clause'].includes(
      parent.type,
    )
  )
    return true;
  if (parent.type !== 'if_statement') return;
  const test = unwrapWriteTarget(parent.childForFieldName('condition'), false);
  return test?.type !== (child.type === 'else_clause' ? 'true' : 'false');
}

function sameLabel(owner: SyntaxNode, label: SyntaxNode) {
  return (
    canonicalTypeScriptName(owner.childForFieldName('label')?.text ?? '') ===
    canonicalTypeScriptName(label.text)
  );
}

function loopStatement(loop: SyntaxNode, label?: SyntaxNode | null) {
  let outer = loop;
  for (let parent = outer.parent; parent; parent = outer.parent) {
    const owner =
      parent.type === 'statement_block' && singleBranch(parent)?.id === outer.id
        ? parent.parent
        : parent;
    if (owner?.type !== 'labeled_statement') break;
    outer = owner;
    if (label && sameLabel(outer, label)) return outer;
  }
  return label ? undefined : outer;
}

function loopReachesUse(loop: SyntaxNode, use: SyntaxNode) {
  if (reachesUse(loop, use)) return true;
  const outer = loopStatement(loop);
  return outer && outer.id !== loop.id && reachesUse(outer, use);
}

function crossesControl(
  parent: SyntaxNode,
  child: SyntaxNode,
  exit: SyntaxNode,
  label: SyntaxNode | null,
) {
  if (parent.type === 'labeled_statement') return !label || !sameLabel(parent, label);
  if (loopTypes.has(parent.type))
    return (
      !!label &&
      (parent.type === 'do_statement' ||
        unwrapWriteTarget(parent.childForFieldName('condition'), false)?.type !== 'false')
    );
  if (parent.type.startsWith('switch_')) return !!label || exit.type === 'continue_statement';
  return reachesTransfer(parent, child);
}

// An unlabelled transfer stops at the nearest applicable control statement.
// A label identifies the target even across another loop or switch.
function exitsLoop(exit: SyntaxNode, body: SyntaxNode, terminated: ReadonlyMap<number, number>) {
  const label = exit.childForFieldName('label');
  for (let child = exit; child.id !== body.id; ) {
    const parent = child.parent;
    if (!parent) return;
    const end = terminated.get(parent.id);
    if (end !== undefined && end <= exit.startIndex) return false;
    const reached = crossesControl(parent, child, exit, label);
    if (!reached) return reached;
    child = parent;
  }
  if (!label || (body.parent && loopStatement(body.parent, label))) return true;
}

// Overload selection uses TypeScript's flow at the transfer. A later write
// in a finally clause is not the input to an earlier break.
function reachesExit(write: SyntaxNode, exit: SyntaxNode) {
  if (reachesUse(write, exit)) return true;
  const finalizer = write.parent?.parent?.parent;
  return (
    finalizer?.type === 'finally_clause' && !!finalizer.parent && reachesUse(finalizer.parent, exit)
  );
}

const abruptStatements = [
  'break_statement',
  'continue_statement',
  'return_statement',
  'throw_statement',
];

function leavesOwner(parent: SyntaxNode, child: SyntaxNode) {
  if (parent.type === 'if_statement')
    return (
      child.type === 'else_clause' && terminatesBranch(parent.childForFieldName('consequence'))
    );
  if (parent.type === 'try_statement')
    return child.type === 'finally_clause' || !parent.childForFieldName('handler');
  return (
    parent.type === 'statement_block' ||
    parent.type === 'else_clause' ||
    parent.type === 'finally_clause'
  );
}

function recordTermination(node: SyntaxNode, terminated: Map<number, number>) {
  for (let parent = node.parent; parent && leavesOwner(parent, node); parent = parent.parent) {
    if (parent.type === 'statement_block') {
      if (terminated.has(parent.id)) return;
      // A finally clause still executes inside an otherwise terminal try.
      terminated.set(parent.id, node.endIndex);
    }
    node = parent;
  }
}

// Multiple bindings and reads can share one loop. Cache only syntax evidence,
// keeping the active write list and use position out of the cache.
const transfersByBody = new WeakMap<SyntaxNode, readonly SyntaxNode[]>();

// Tree-sitter yields transfers in source order. Once a statement block
// terminates, later transfers in that same block are unreachable.
function loopTransfers(body: SyntaxNode) {
  const cached = transfersByBody.get(body);
  if (cached) return cached;
  const terminated = new Map<number, number>();
  const transfers: SyntaxNode[] = [];
  for (const node of body.descendantsOfType(abruptStatements)) {
    if (node.type === 'break_statement' || node.type === 'continue_statement') {
      const reaches = exitsLoop(node, body, terminated);
      if (reaches === undefined) return;
      if (reaches) transfers.push(node);
    }
    recordTermination(node, terminated);
  }
  transfersByBody.set(body, transfers);
  return transfers;
}

function reachesAfterBranch(statement: SyntaxNode, exit: SyntaxNode) {
  if (reachesUse(statement, exit)) return true;
  const clause = statement.parent?.parent;
  const attempt =
    clause?.type === 'catch_clause' || clause?.type === 'finally_clause' ? clause.parent : clause;
  if (attempt?.type !== 'try_statement') return false;
  const finalizer = attempt.childForFieldName('finalizer');
  return reachesUse(attempt, exit) || (finalizer && containsNode(finalizer, exit));
}

/** Which value reaches the continuation of a direct assignment branch? */
export function branchEffect(path: NonNullable<ReturnType<typeof expressionBranch>>) {
  const condition = unwrapWriteTarget(path.statement.childForFieldName('condition'), false);
  if (!condition) return;
  const constant = condition.type === 'true' || condition.type === 'false';
  if (terminatesBranch(path.branch) || (constant && (condition.type === 'true') === path.alternate))
    return 'prior';
  return constant || terminatesBranch(path.opposite ?? null) ? 'written' : 'conditional';
}

function branchExit(
  path: NonNullable<ReturnType<typeof argumentBranch>>,
  value: SyntaxNode,
  prior: SyntaxNode | undefined,
  exit: SyntaxNode,
): ArgumentPaths | undefined {
  if (path.opposite && containsNode(path.opposite, exit)) return { prior };
  if (!reachesAfterBranch(path.statement, exit)) return;
  const effect = branchEffect(path);
  if (effect === 'prior') return { prior };
  if (!singleBranch(path.branch)) return;
  if (effect === 'written') return { prior: value };
  if (effect === 'conditional') return { prior, written: value };
}

function exitPaths(
  body: SyntaxNode,
  writes: readonly SyntaxNode[],
  exit: SyntaxNode,
): ArgumentPaths | undefined {
  const source = latestWrite(writes, exit);
  if (!source || !containsNode(body, source)) return {};
  const value = source.childForFieldName('right');
  if (source.type !== 'assignment_expression' || !value) return;
  if (reachesExit(source, exit)) return { prior: value };
  const path = argumentBranch(source);
  if (!path) return;
  const earlier = latestWrite(writes, source);
  if (!earlier || !containsNode(body, earlier)) return branchExit(path, value, undefined, exit);
  const prior = earlier.childForFieldName('right');
  if (earlier.type !== 'assignment_expression' || !prior) return;
  if (
    !reachesExit(earlier, exit) &&
    !(path.opposite && argumentBranch(earlier)?.branch.id === path.opposite.id)
  )
    return;
  return branchExit(path, value, prior, exit);
}

function loopOutput(
  body: SyntaxNode,
  writes: readonly SyntaxNode[],
  entered: boolean,
  repeats: boolean,
): ArgumentPaths | undefined {
  const exits = loopTransfers(body);
  if (!exits) return;
  const values = new Map<number, SyntaxNode>();
  let retained = !entered;
  for (const exit of exits) {
    if (repeats && exit.type === 'continue_statement') continue;
    const paths = exitPaths(body, writes, exit);
    if (!paths) return;
    retained ||= !paths.prior;
    if (paths.prior) values.set(paths.prior.id, paths.prior);
    if (paths.written) values.set(paths.written.id, paths.written);
    if (values.size > 2) return;
  }
  const [first, second] = values.values();
  if (retained) return { written: first, earlier: second };
  return first ? { prior: first, written: second } : { unreachable: true };
}

function terminalLoop(body: SyntaxNode) {
  let stop = branchTail(body);
  if (stop?.type === 'try_statement' && !stop.childForFieldName('handler'))
    stop = branchTail(stop.childForFieldName('body'));
  return stop?.type === 'return_statement' || stop?.type === 'throw_statement';
}

function outerLoopBody(body: SyntaxNode) {
  const parent = body.parent;
  if (parent && loopTypes.has(parent.type)) return { loop: parent, body };
  const attempt =
    parent?.type === 'finally_clause' || parent?.type === 'catch_clause' ? parent.parent : parent;
  if (attempt?.type !== 'try_statement') return;
  const block = attempt.parent;
  body = block?.type === 'statement_block' ? block : attempt;
  const loop = body.parent;
  if (loop && loopTypes.has(loop.type)) return { loop, body };
}

function loopContinuation(
  loop: SyntaxNode,
  body: SyntaxNode,
  written: SyntaxNode | undefined,
  writes: readonly SyntaxNode[],
) {
  const condition = unwrapWriteTarget(loop.childForFieldName('condition'), false);
  if (condition?.type === 'false' && loop.type !== 'do_statement') return {};
  const entered = mustEnterLoop(loop, condition);
  if (terminalLoop(body)) {
    // A continue can only leave the loop if its condition can become false.
    const repeats = entered && (loop.type !== 'do_statement' || condition?.type === 'true');
    return loopOutput(body, writes, entered, repeats);
  }
  if (!written) return;
  if (!entered) return { written };
  const statement = written.parent?.parent;
  const first = body.id === statement?.id || body.firstNamedChild?.id === statement?.id;
  return first ? { prior: written } : { written };
}

/** Retain only writes that can flow past their enclosing control statement. */
export function loopPaths(
  write: SyntaxNode,
  use: SyntaxNode,
  writes: readonly SyntaxNode[],
): ArgumentPaths | undefined {
  if (write.type !== 'assignment_expression' || !isValueIdentifier(write.childForFieldName('left')))
    return;
  const statement = write.parent;
  if (statement?.type !== 'expression_statement') return;
  const block = statement.parent;
  const direct = block?.type === 'statement_block' ? block : statement;
  const enclosing = outerLoopBody(direct);
  if (!enclosing) return;
  const { loop, body } = enclosing;
  const written = write.childForFieldName('right');
  if (!written) return;
  if (containsNode(body, use))
    return body === direct ? loopInput(body, use, write, writes) : undefined;
  return afterLoop(loop, body, use, writes, body === direct ? written : undefined);
}

function afterLoop(
  loop: SyntaxNode,
  body: SyntaxNode,
  use: SyntaxNode,
  writes: readonly SyntaxNode[],
  written?: SyntaxNode,
): ArgumentPaths | undefined {
  if (!loopReachesUse(loop, use)) return;
  const paths: ArgumentPaths | undefined = loopContinuation(loop, body, written, writes);
  if (!paths || paths.unreachable || paths.prior) return paths;
  const before = latestWrite(writes, loop);
  if (!before) return paths;
  const prior = before.childForFieldName('right');
  if (before.type === 'assignment_expression' && prior && reachesUse(before, loop))
    return { ...paths, prior };
}

function mustEnterLoop(loop: SyntaxNode, condition: SyntaxNode | null) {
  if (loop.type === 'do_statement' || condition?.type === 'true') return true;
  return loop.type === 'for_statement' && (!condition || condition.type === 'empty_statement');
}

/** A read before the first write can see the last completed iteration. */
function loopInput(
  body: SyntaxNode,
  use: SyntaxNode,
  write: SyntaxNode,
  writes: readonly SyntaxNode[],
): ArgumentPaths | undefined {
  if (use.endIndex > write.startIndex) return;
  const last = writes[firstWriteIndex(writes, body.endIndex) - 1];
  if (!last || !containsNode(body, last)) return;
  if (last.id !== write.id && last.parent?.parent?.id !== body.id) return;
  const final = last.childForFieldName('right');
  if (!final) return;
  return terminatesBranch(body) && body.lastNamedChild?.type !== 'continue_statement'
    ? {}
    : { written: final };
}

/** A nested conditional may leave a mutable boolean unchanged on one
 * path and assign a literal on another. Match the leaves to the recorded
 * writes so a shadowed binding, call or compound assignment can't enter
 * the join. Only follow two levels of single-statement branches. */
export function booleanAssignments(
  write: SyntaxNode,
  writes: readonly SyntaxNode[],
  use: SyntaxNode,
  initial: SyntaxNode,
  name: string,
) {
  const branch = argumentBranch(write);
  if (!branch) return;
  const root = enclosingDecision(branch.statement, use);
  if (!root) return;
  const previous = latestWrite(writes, root);
  if (previous && (previous.type !== 'assignment_expression' || !reachesUse(previous, root)))
    return;
  const input = previous ? previous.childForFieldName('right') : initial;
  if (input?.type !== 'true' && input?.type !== 'false') return;
  return booleanArm(root, 2, input.type, name, writes);
}

function enclosingDecision(statement: SyntaxNode, use: SyntaxNode) {
  if (reachesUse(statement, use)) return statement;
  const block = statement.parent?.type === 'statement_block' ? statement.parent : statement;
  const parent = block.parent;
  const outer = parent?.type === 'else_clause' ? parent.parent : parent;
  if (outer?.type === 'if_statement' && reachesUse(outer, use)) return outer;
}

function booleanArm(
  branch: SyntaxNode,
  depth: number,
  input: string,
  name: string,
  writes: readonly SyntaxNode[],
): string | undefined {
  const node = singleBranch(branch);
  if (!node) return;
  if (node.type === 'expression_statement') return booleanWrite(node, writes);
  if (node.type !== 'if_statement' || depth === 0) return;
  const condition = unwrapWriteTarget(node.childForFieldName('condition'), false);
  const yes = node.childForFieldName('consequence');
  const no = node.childForFieldName('alternative')?.lastNamedChild;
  if (!condition || !yes) return;
  const fallback = booleanInput(condition, name, input, false);
  if (!fallback) return;
  const taken = booleanInput(condition, name, input, true);
  if (!taken) return;
  const assigned = booleanArm(yes, depth - 1, taken, name, writes);
  if (condition.type === 'true') return assigned;
  const other = no ? booleanArm(no, depth - 1, fallback, name, writes) : fallback;
  if (condition.type === 'false' || assigned === 'never') return other;
  if (other === 'never' || assigned === other) return assigned;
  if (assigned && other) return 'boolean';
}

export function singleBranch(branch: SyntaxNode) {
  if (branch.type !== 'statement_block') return branch;
  if (branch.namedChildCount === 1) return branch.firstNamedChild;
}

function booleanWrite(node: SyntaxNode, writes: readonly SyntaxNode[]) {
  const assignment = node.firstNamedChild;
  if (
    assignment?.type !== 'assignment_expression' ||
    !isValueIdentifier(assignment.childForFieldName('left'))
  )
    return;
  if (writes[firstWriteIndex(writes, assignment.startIndex)]?.id !== assignment.id) return;
  const type = assignment.childForFieldName('right')?.type;
  if (type === 'true' || type === 'false') return type;
}

function booleanInput(condition: SyntaxNode, name: string, input: string, taken: boolean) {
  if (condition.type === 'true' || condition.type === 'false') return input;
  const negate = condition.childForFieldName('operator')?.type === '!';
  const test = negate
    ? unwrapWriteTarget(condition.childForFieldName('argument'), false)
    : condition;
  if (!isValueIdentifier(test)) return;
  if (canonicalTypeScriptName(test.text) !== name) return input;
  return String(taken !== negate) === input ? input : 'never';
}

export function nestedPaths(
  statement: SyntaxNode,
  use: SyntaxNode,
  write: SyntaxNode,
  typed: boolean,
  writes: readonly SyntaxNode[],
): ArgumentPaths | undefined {
  const parent = statement.parent;
  const block = parent?.type === 'statement_block' ? parent : statement;
  const enclosing = outerLoopBody(block);
  if (enclosing && terminalLoop(enclosing.body))
    return afterLoop(enclosing.loop, enclosing.body, use, writes);
  const prior = latestWrite(writes, write);
  const outer = block.parent;
  if (!outer || !reachesUse(outer, use)) return;
  if (outer.type !== 'while_statement' && !(typed && outer.type === 'if_statement')) return;
  if (outer.childForFieldName('alternative')) return;
  const condition = unwrapWriteTarget(outer.childForFieldName('condition'), false);
  const inner = unwrapWriteTarget(statement.childForFieldName('condition'), false);
  if (prior && (prior.type !== 'assignment_expression' || !reachesUse(prior, outer))) return;
  const previous = prior?.childForFieldName('right') ?? undefined;
  if (
    condition?.type === 'false' ||
    (inner?.type === 'false' && !statement.childForFieldName('alternative'))
  )
    return { prior: previous };
  const written = write.childForFieldName('right');
  if (!written) return;
  if (condition?.type === 'true' && inner?.type === 'true') return { prior: written };
  return { prior: previous, written };
}

export function independentTest(condition: SyntaxNode | null, name: string) {
  let node = unwrapWriteTarget(condition, false);
  if (node?.childForFieldName('operator')?.type === '!')
    node = unwrapWriteTarget(node.childForFieldName('argument'), false);
  return node?.type === 'identifier' && canonicalTypeScriptName(node.text) !== name;
}

/** A previous optional write with an independent test retains the input
 * union. Two different boolean writes can widen a literal initializer. */
export function adjacentBranches(
  prior: SyntaxNode | undefined,
  statement: SyntaxNode,
  condition: SyntaxNode,
  written: SyntaxNode,
  writes: readonly SyntaxNode[],
  region: { readonly name: string },
): ArgumentPaths | undefined {
  if (!prior || latestWrite(writes, prior) || !independentTest(condition, region.name)) return;
  const path = argumentBranch(prior);
  if (!path || path.opposite || path.statement.id !== statement.previousNamedSibling?.id) return;
  if (!independentTest(path.statement.childForFieldName('condition'), region.name)) return;
  if (terminatesBranch(path.branch)) return { written };
  const earlier = prior.childForFieldName('right');
  if (earlier && primitiveInitializerType(earlier)) return { written, earlier };
}

export function priorArgument(
  prior: SyntaxNode | undefined,
  use: SyntaxNode,
  statement: SyntaxNode,
  opposite: SyntaxNode | null | undefined,
  writes: readonly SyntaxNode[],
  guard: WriteRegion,
) {
  if (!prior) return;
  if (containsNode(statement, prior)) {
    const path = argumentBranch(prior);
    if (!path || path.branch.id !== opposite?.id) return null;
  } else if (receiverAssignmentKind(use, prior, writes, guard) !== 'assignment') return null;
  return prior.childForFieldName('right');
}

export function assignedPaths(right: SyntaxNode): ArgumentPaths | undefined {
  const value = unwrapWriteTarget(right, false);
  if (value?.type !== 'ternary_expression') return { prior: right };
  const condition = unwrapWriteTarget(value.childForFieldName('condition'), false);
  const yes = value.childForFieldName('consequence');
  const no = value.childForFieldName('alternative');
  if (!yes || !no) return;
  if (condition?.type === 'true') return { prior: yes };
  if (condition?.type === 'false') return { prior: no };
  return { prior: yes, written: no };
}

export function branchTail(node: SyntaxNode | null) {
  if (node?.type === 'statement_block') node = node.lastNamedChild;
  while (node?.isExtra) node = node.previousNamedSibling;
  return node;
}

export function terminatesBranch(node: SyntaxNode | null): boolean {
  node = branchTail(node);
  return !!node && abruptStatements.includes(node.type);
}
