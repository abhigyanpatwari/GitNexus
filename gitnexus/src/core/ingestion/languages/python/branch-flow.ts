import type { CaptureMatch } from 'gitnexus-shared';
import { nodeToCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import type { BranchArm } from './branch-arms.js';
import { pythonValueBindingsInScope } from './builtin-descriptors.js';

const SEQUENCES = new Set(['tuple', 'list']);
const SCOPES = new Set(['function_definition', 'lambda', 'class_definition', 'module']);
const SPLATS = new Set(['list_splat', 'dictionary_splat']);

function operands(node: SyntaxNode): SyntaxNode[] {
  return node.namedChildren.filter((child) => child.type !== 'comment');
}

function ungroup(node: SyntaxNode | null): SyntaxNode | null {
  while (node?.type === 'parenthesized_expression') node = node.firstNamedChild;
  return node;
}

function stringTruth(node: SyntaxNode): boolean | undefined {
  const parts = operands(node);
  const prefix = parts[0]?.text.toLowerCase() ?? '';
  if (prefix.includes('t')) return undefined;
  const raw = prefix.includes('r');
  const visible = parts.some(
    (part) =>
      part.type === 'string_content' && (raw || part.text.replaceAll(/\\\r?\n/g, '') !== ''),
  );
  if (visible) return true;
  return parts.some((part) => part.type === 'interpolation') ? undefined : false;
}

function stringsTruth(node: SyntaxNode): boolean | undefined {
  if (node.type === 'string') return stringTruth(node);
  let result: boolean | undefined = false;
  for (const part of operands(node)) {
    const truth = stringTruth(part);
    if (truth) return true;
    if (truth === undefined) result = undefined;
  }
  return result;
}

/** A truth value established without invoking a Python object's conversion hooks. */
export function literalTruth(expression: SyntaxNode | null): boolean | undefined {
  let node = ungroup(expression);
  let invert = false;
  while (node?.type === 'not_operator') {
    invert = !invert;
    node = ungroup(node.firstNamedChild);
  }
  switch (node?.type) {
    case 'true':
      return !invert;
    case 'false':
    case 'none':
      return invert;
    case 'integer':
    case 'float':
      return (Number(node.text.replaceAll('_', '').replaceAll(/[jJ]$/g, '')) !== 0) !== invert;
    case 'string':
    case 'concatenated_string': {
      const truth = stringsTruth(node);
      return truth === undefined ? undefined : truth !== invert;
    }
    case 'list':
    case 'tuple':
    case 'set':
    case 'dictionary': {
      const items = operands(node);
      if (items.some((item) => SPLATS.has(item.type))) return undefined;
      return items.length > 0 !== invert;
    }
    default:
      return undefined;
  }
}

function bareWalrus(node: SyntaxNode, name: string): SyntaxNode | undefined {
  const value = ungroup(node);
  if (value?.type === 'named_expression' && value.childForFieldName('name')?.text === name)
    return value;
  return undefined;
}

interface OperandArm {
  readonly taken: boolean | undefined;
  readonly followed: boolean;
  readonly alternatives?: readonly SyntaxNode[];
}

function operandArm(expression: SyntaxNode, child: SyntaxNode): OperandArm | undefined {
  if (
    expression.type === 'boolean_operator' &&
    expression.childForFieldName('right')?.id === child.id
  ) {
    const left = literalTruth(expression.childForFieldName('left'));
    const requires = expression.childForFieldName('operator')?.type === 'and';
    return { taken: left === undefined ? undefined : left === requires, followed: false };
  }
  if (expression.type !== 'conditional_expression') return undefined;
  const [yes, condition, no] = operands(expression);
  if (!yes || !condition || !no || condition.id === child.id) return undefined;
  const test = literalTruth(condition);
  const first = child.id === yes.id;
  return {
    taken: test === undefined ? undefined : test === first,
    followed: first,
    alternatives: [yes, no],
  };
}

/** A true if/elif condition of the form lhs and rhs reached its right operand. */
function takenConsequence(expression: SyntaxNode): SyntaxNode | null {
  if (
    expression.type !== 'boolean_operator' ||
    expression.childForFieldName('operator')?.type !== 'and'
  )
    return null;
  let condition = expression;
  while (condition.parent?.type === 'parenthesized_expression') condition = condition.parent;
  const statement = condition.parent;
  if (statement?.type !== 'if_statement' && statement?.type !== 'elif_clause') return null;
  return statement.childForFieldName('condition')?.id === condition.id
    ? statement.childForFieldName('consequence')
    : null;
}

function preservesParameter(assignment: SyntaxNode, fn: SyntaxNode, name: string): boolean {
  const bindings = pythonValueBindingsInScope(fn, name);
  if (bindings.length !== 2 || bindings[1]?.parent?.id !== assignment.id) return false;
  const parameter = bindings[0]?.parent;
  if (parameter?.type !== 'typed_parameter' && parameter?.type !== 'typed_default_parameter')
    return false;
  const call = assignment.childForFieldName('value');
  const callee = call?.childForFieldName('function');
  return (
    callee?.type === 'identifier' &&
    parameter.childForFieldName('type')?.text === callee.text &&
    classEffects(call)?.defaultInit === true
  );
}

function settledOperands(
  options: readonly SyntaxNode[] | undefined,
  name: string,
  rebinds: (read: string) => boolean,
): Pick<BranchArm, 'settledBy' | 'rebinds'> {
  const writes = options?.map((part) => bareWalrus(part, name));
  if (!writes?.every((write): write is SyntaxNode => write !== undefined)) return {};
  return { settledBy: writes, rebinds };
}

/** Operand guards of a walrus, from innermost to outermost. The left boolean
 * operand and the condition of a ternary are always evaluated. */
export function walrusBranches(
  declaration: SyntaxNode,
  name: string,
  fn: SyntaxNode,
  rebinds: (expression: SyntaxNode, read: string) => boolean,
): BranchArm[] {
  let node: SyntaxNode | null = declaration;
  if (node.type === 'identifier') node = node.parent;
  if (node?.type !== 'named_expression') return [];
  const splits: BranchArm[] = [];
  let preserves: boolean | undefined;
  let child = node;
  for (let parent = child.parent; parent !== null; parent = parent.parent) {
    if (SCOPES.has(parent.type) || parent.type === 'block') break;
    const arm = operandArm(parent, child);
    if (arm?.taken === false) return [{ arm: node, join: node, followed: false, skipped: true }];
    if (arm !== undefined && arm.taken === undefined) {
      const join = parent;
      const consequence = takenConsequence(join);
      preserves ??= preservesParameter(node, fn, name);
      splits.push({
        arm: consequence ?? child,
        join: consequence ?? join,
        followed: arm.followed,
        ...(preserves ? { definite: true as const } : {}),
        ...settledOperands(arm.alternatives, name, (read) => rebinds(join, read)),
      });
    }
    child = parent;
  }
  return splits;
}

/** A capture/wildcard sequence statically matches a list/tuple literal of the
 * same arity. No user-defined matching or iteration protocol is involved. */
function sequencePattern(clause: SyntaxNode): readonly SyntaxNode[] | undefined {
  const pattern = clause.namedChildren.find(
    (node) => node.type === 'case_pattern',
  )?.firstNamedChild;
  if (pattern?.type !== 'list_pattern' && pattern?.type !== 'tuple_pattern') return undefined;
  // (p) groups a capture, whereas (p,) is a sequence pattern.
  if (pattern.type === 'tuple_pattern' && !pattern.children.some((part) => part.type === ','))
    return undefined;
  return operands(pattern);
}

function matchedItems(clause: SyntaxNode): Map<number, SyntaxNode> | undefined {
  const match = clause.parent?.parent;
  const subject = ungroup(match?.childForFieldName('subject') ?? null);
  const first = clause.parent?.namedChildren.find((node) => node.type === 'case_clause');
  if (first?.id !== clause.id || !subject || !SEQUENCES.has(subject.type)) return undefined;
  const parts = sequencePattern(clause);
  const items = operands(subject);
  if (items.length !== parts?.length || items.some((item) => SPLATS.has(item.type)))
    return undefined;
  return captureItems(items, parts);
}

function captureItems(
  items: readonly SyntaxNode[],
  parts: readonly SyntaxNode[],
): Map<number, SyntaxNode> | undefined {
  const captures = new Map<number, SyntaxNode>();
  for (const [index, part] of parts.entries()) {
    if (part.type !== 'case_pattern') return undefined;
    if (part.text === '_') continue;
    const dotted = part.firstNamedChild;
    const name = dotted?.firstNamedChild;
    const item = items[index];
    if (!name || !item || dotted?.type !== 'dotted_name' || dotted.namedChildCount !== 1)
      return undefined;
    captures.set(name.id, item);
  }
  return captures;
}

const patternItems = new WeakMap<object, Map<number, Map<number, SyntaxNode> | undefined>>();
function matchedItem(clause: SyntaxNode, name: SyntaxNode): SyntaxNode | undefined {
  let clauses = patternItems.get(clause.tree);
  if (!clauses) {
    clauses = new Map();
    patternItems.set(clause.tree, clauses);
  }
  if (!clauses.has(clause.id)) clauses.set(clause.id, matchedItems(clause));
  return clauses.get(clause.id)?.get(name.id);
}

/** Keep pattern bindings when a guard fails, including in following cases. */
export function guardedBindingArm(
  clause: SyntaxNode,
  declaration: SyntaxNode,
): BranchArm | undefined {
  if (clause.type !== 'case_clause') return undefined;
  const guard = clause.childForFieldName('guard');
  if (!guard) return undefined;
  const test = literalTruth(guard.firstNamedChild);
  if (declaration.startIndex >= guard.endIndex) {
    return test === false
      ? { arm: declaration, join: declaration, followed: false, skipped: true }
      : undefined;
  }
  if (test === true) return undefined;
  return {
    arm: clause,
    join: clause,
    followed: false,
    ...(matchedItem(clause, declaration) ? { definite: true as const } : {}),
  };
}

/** Synthesise a fact for a bare pattern capture, including explicit unknown
 * ownership when either the incoming sequence or the element type is unknown. */
export function guardedCapture(clause: SyntaxNode, name: SyntaxNode): CaptureMatch | undefined {
  if (clause.childForFieldName('guard') === null || name.parent?.type !== 'dotted_name')
    return undefined;
  const item = ungroup(matchedItem(clause, name) ?? null);
  const callee = item?.type === 'call' ? item.childForFieldName('function') : null;
  const typed = callee?.type === 'identifier' || callee?.type === 'attribute';
  const tag = typed ? '@type-binding.constructor' : '@type-binding.alias';
  return {
    [tag]: nodeToCapture(tag, name),
    '@type-binding.name': nodeToCapture('@type-binding.name', name),
    '@type-binding.type': nodeToCapture('@type-binding.type', typed ? callee : name),
    ...(typed ? {} : { '@type-binding.untyped': nodeToCapture('@type-binding.untyped', name) }),
  };
}

/** An unambiguous module class, or the absence of a local override of a builtin. */
function moduleBindings(at: SyntaxNode, name: string): readonly SyntaxNode[] | undefined {
  if (externalWrites(at.tree.rootNode).globals.has(name)) return undefined;
  for (let scope = at.parent; scope !== null; scope = scope.parent) {
    if (!SCOPES.has(scope.type)) continue;
    const bindings = pythonValueBindingsInScope(scope, name);
    if (scope.type === 'module') return bindings;
    if (bindings.length > 0) return undefined;
  }
  return undefined;
}

function plainClass(call: SyntaxNode | null): SyntaxNode | undefined {
  if (call?.type !== 'call') return undefined;
  const callee = call.childForFieldName('function');
  if (callee?.type !== 'identifier') return undefined;
  const bindings = moduleBindings(call, callee.text);
  const definition = bindings?.length === 1 ? bindings[0]?.parent : null;
  if (definition?.type !== 'class_definition' || definition.parent?.type !== 'module')
    return undefined;
  if (definition.childForFieldName('superclasses') !== null) return undefined;
  if (externalWrites(call.tree.rootNode).lastWildcard > definition.endIndex) return undefined;
  return definition.childForFieldName('body') ?? undefined;
}

function returnsFalse(method: SyntaxNode): boolean {
  const suite = method.childForFieldName('body');
  if (!suite) return false;
  const [statement, ...rest] = operands(suite);
  if (rest.length || !statement) return false;
  if (statement.type === 'pass_statement') return true;
  if (statement.type !== 'return_statement') return false;
  return statement.namedChildCount === 0 || literalTruth(statement.firstNamedChild) === false;
}

interface ClassEffects {
  readonly defaultInit: boolean;
  readonly propagating: ReadonlySet<string>;
}
const effectsByTree = new WeakMap<object, Map<number, ClassEffects>>();

function classEffects(call: SyntaxNode | null): ClassEffects | undefined {
  const body = plainClass(call);
  if (!body) return undefined;
  let classes = effectsByTree.get(body.tree);
  if (!classes) {
    classes = new Map();
    effectsByTree.set(body.tree, classes);
  }
  const memo = classes.get(body.id);
  if (memo) return memo;
  const methods = operands(body).filter((node) => node.type !== 'pass_statement');
  const plain = methods.every((node) => node.type === 'function_definition');
  const named = new Map(methods.map((node) => [node.childForFieldName('name')?.text, node]));
  const defaultInit = plain && !named.has('__new__') && !named.has('__init__');
  const propagating = new Set<string>();
  for (const name of ['__exit__', '__aexit__']) {
    const method = named.get(name);
    if (!defaultInit || !method) continue;
    const async = method.children.some((part) => part.type === 'async');
    if (async === (name === '__aexit__') && returnsFalse(method)) propagating.add(name);
  }
  const effects = { defaultInit, propagating };
  classes.set(body.id, effects);
  return effects;
}

function propagates(item: SyntaxNode, method: string): boolean {
  let value = item.childForFieldName('value');
  if (value?.type === 'as_pattern') value = value.firstNamedChild;
  return classEffects(value)?.propagating.has(method) === true;
}

function defaultConstruction(value: SyntaxNode | null): boolean {
  return (
    value?.childForFieldName('arguments')?.namedChildCount === 0 &&
    classEffects(value)?.defaultInit === true
  );
}

/** A manager can suppress an error in the suite, including in an assignment's
 * RHS. A first, non-throwing store has already happened on that exit. */
export function managerCompletion(
  node: SyntaxNode,
  body: SyntaxNode,
): { propagates: true } | { propagates: false; firstWrite?: SyntaxNode } {
  const clause = node.namedChildren.find((child) => child.type === 'with_clause');
  if (!clause) return { propagates: false };
  const items = operands(clause);
  const method = node.firstChild?.type === 'async' ? '__aexit__' : '__exit__';
  if (items.every((item) => propagates(item, method))) return { propagates: true };
  if (items.length !== 1) return { propagates: false };
  const alias = items[0]?.childForFieldName('value')?.childForFieldName('alias');
  if (alias && alias.firstNamedChild?.type !== 'identifier') return { propagates: false };
  const firstWrite = operands(body)[0]?.firstNamedChild;
  if (
    firstWrite?.type !== 'assignment' ||
    firstWrite.childForFieldName('left')?.type !== 'identifier'
  )
    return { propagates: false };
  if (!defaultConstruction(firstWrite.childForFieldName('right'))) return { propagates: false };
  return { propagates: false, firstWrite };
}

interface ExternalWrites {
  readonly globals: Set<string>;
  lastWildcard: number;
}
const writesByTree = new WeakMap<object, ExternalWrites>();
function externalWrites(root: SyntaxNode): ExternalWrites {
  const cached = writesByTree.get(root.tree);
  if (cached) return cached;
  const writes: ExternalWrites = { globals: new Set(), lastWildcard: -1 };
  for (const statement of root.descendantsOfType(['wildcard_import', 'global_statement'])) {
    if (statement.type === 'wildcard_import')
      writes.lastWildcard = Math.max(writes.lastWildcard, statement.startIndex);
    else for (const name of statement.namedChildren) writes.globals.add(name.text);
  }
  writesByTree.set(root.tree, writes);
  return writes;
}

interface LiteralRange {
  readonly first: number;
  readonly single: boolean;
}

function literalRange(iterable: SyntaxNode): LiteralRange | undefined {
  if (iterable.type !== 'call' || iterable.childForFieldName('function')?.text !== 'range')
    return undefined;
  const args = iterable.childForFieldName('arguments');
  if (!args) return undefined;
  const values = operands(args);
  if (!values.length || values.length > 3 || values.some((part) => part.type !== 'integer'))
    return undefined;
  const numbers = values.map((value) => Number(value.text.replaceAll('_', '')));
  if (!numbers.every(Number.isSafeInteger)) return undefined;
  if (
    moduleBindings(iterable, 'range')?.length !== 0 ||
    externalWrites(iterable.tree.rootNode).lastWildcard >= 0
  )
    return undefined;
  const [start, stop, step = 1] = numbers.length === 1 ? [0, ...numbers] : numbers;
  if (start === undefined || stop === undefined || step === 0 || start >= stop) return undefined;
  return { first: start, single: start + step >= stop };
}

/** A later iteration cannot enter a leading `if i == first` for the builtin
 * range; the integer loop target is rebound immediately before its condition. */
export function loopReentry(
  loop: SyntaxNode,
  top: SyntaxNode,
  body: SyntaxNode,
): SyntaxNode | undefined {
  if (loop.type !== 'for_statement') return top;
  const iterable = ungroup(top);
  if (!iterable) return top;
  if (SEQUENCES.has(iterable.type)) {
    const items = operands(iterable);
    if (items.length === 1 && !items.some((child) => SPLATS.has(child.type))) return undefined;
  }
  const range = literalRange(iterable);
  if (!range) return top;
  if (range.single) return undefined;
  const first = body.namedChildren.find((node) => node.type !== 'comment');
  if (first?.type !== 'if_statement') return top;
  if (!isFirstRangeGuard(first, loop.childForFieldName('left'), range.first)) return top;
  return first.childForFieldName('consequence') ?? top;
}

function isFirstRangeGuard(first: SyntaxNode, target: SyntaxNode | null, initial: number): boolean {
  const condition = ungroup(first.childForFieldName('condition'));
  if (condition?.type !== 'comparison_operator' || condition.childCount !== 3) return false;
  const [left, operator, right] = condition.children;
  if (operator?.type !== '==' || target?.type !== 'identifier') return false;
  const value = left?.type === 'identifier' && left.text === target.text ? right : left;
  const name = value === right ? left : right;
  if (name?.type !== 'identifier' || name.text !== target.text || value?.type !== 'integer')
    return false;
  return initial === Number(value.text.replaceAll('_', ''));
}
