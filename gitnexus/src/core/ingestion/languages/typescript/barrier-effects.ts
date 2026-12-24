import type {
  BarrierAlias,
  BarrierAliasAccess,
  BarrierEffects,
  BarrierPath,
  BarrierWrite,
} from '../../taint/value-refinement.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { propertyValueNode } from './property-assignment-loop.js';

interface Operands {
  resolve(node: SyntaxNode): number;
  key(node: SyntaxNode): string | undefined;
  opaque(node: SyntaxNode): boolean;
  external(node: SyntaxNode): boolean;
}

interface Target {
  binding: number;
  path: BarrierPath;
}

function unwrap(node: SyntaxNode | null): SyntaxNode | null {
  return propertyValueNode(node ?? undefined) ?? null;
}

function isMember(node: SyntaxNode): boolean {
  return node.type === 'member_expression' || node.type === 'subscript_expression';
}

/** Keep the root and every selected slot. An unknown subscript may select any slot. */
function targetOf(node: SyntaxNode | null, operands: Operands): Target | undefined {
  let root = unwrap(node);
  const path: (string | null)[] = [];
  while (root && isMember(root)) {
    const rawKey = root.childForFieldName('property') ?? root.childForFieldName('index');
    const key = root.type === 'member_expression' ? rawKey : unwrap(rawKey);
    const literal = key && (root.type === 'member_expression' || key.type === 'string');
    path.push(literal ? (operands.key(key) ?? null) : null);
    root = unwrap(root.childForFieldName('object'));
  }
  if (root?.type !== 'identifier' && root?.type !== 'shorthand_property_identifier')
    return undefined;
  path.reverse();
  return { binding: operands.resolve(root), path };
}

function assignedMembers(node: SyntaxNode | null, add: (node: SyntaxNode) => void): void {
  const target = unwrap(node);
  if (!target) return;
  if (isMember(target)) add(target);
  else if (
    target.type === 'array_pattern' ||
    target.type === 'object_pattern' ||
    target.type === 'rest_pattern'
  ) {
    for (const child of target.namedChildren) assignedMembers(child, add);
  } else if (target.type === 'pair_pattern')
    assignedMembers(target.childForFieldName('value'), add);
  else if (target.type === 'assignment_pattern')
    assignedMembers(target.childForFieldName('left'), add);
}

function callArguments(node: SyntaxNode): SyntaxNode[] {
  const args = node.childForFieldName('arguments');
  // A tagged template hands the callee the value of each `${...}` substitution.
  if (args?.type === 'template_string')
    return args.namedChildren.flatMap((part) => {
      const value = part.type === 'template_substitution' ? part.namedChild(0) : null;
      return value ? [value] : [];
    });
  return args?.namedChildren.filter((c) => c.type !== 'comment') ?? [];
}

function simpleCondition(statement: SyntaxNode): boolean {
  let test = unwrap(statement);
  while (test?.type === 'unary_expression' && test.childForFieldName('operator')?.type === '!') {
    test = unwrap(test.childForFieldName('argument'));
  }
  if (test?.type !== 'call_expression') return false;
  const args = callArguments(test);
  if (args.length !== 1) return false;
  const arg = args[0];
  return (
    arg.type === 'identifier' ||
    (arg.type === 'member_expression' && arg.childForFieldName('object')?.type === 'identifier')
  );
}

/** A spread literal supplies its elements in positional order. */
function* argumentsInOrder(args: SyntaxNode[]): Generator<SyntaxNode> {
  for (const arg of args) {
    const inner =
      arg.type === 'spread_element'
        ? unwrap(arg.namedChildren.find((child) => !child.isExtra) ?? null)
        : null;
    if (inner?.type === 'array')
      yield* argumentsInOrder(inner.namedChildren.filter((c) => !c.isExtra));
    else yield arg;
  }
}

/** Record a write below `target`: `slots` extend its path; `inside` writes reach anything below it. */
type RecordWrite = (target: SyntaxNode, slots?: BarrierPath, inside?: boolean) => void;

function assignedKeys(source: SyntaxNode, operands: Operands): string[] | undefined {
  if (source.type !== 'object') return undefined;
  const keys: string[] = [];
  for (const entry of source.namedChildren) {
    if (entry.type === 'comment') continue;
    const key = entry.childForFieldName('key');
    const name = key && operands.key(key);
    if (entry.type !== 'pair' || typeof name !== 'string') return undefined;
    keys.push(name);
  }
  return keys;
}

const ASSIGN_TARGET_TYPES = new Set([
  'identifier',
  'member_expression',
  'subscript_expression',
  'object',
  'array',
]);

/**
 * Whether `Object.assign` writes to a target this record can name: a path, or a new
 * literal whose own slots are the only ones written. A spread in first place may supply
 * the target itself, and a conditional or a call result may stand for any of several objects.
 */
function assignTargetKnown(args: SyntaxNode[]): boolean {
  const target = unwrap(args[0] ?? null);
  return target !== null && ASSIGN_TARGET_TYPES.has(target.type);
}

function assignWrites(args: SyntaxNode[], operands: Operands, add: RecordWrite): void {
  const [target, ...sources] = args;
  for (const source of sources) {
    const keys = assignedKeys(source, operands);
    if (!keys) {
      add(target, [null]);
      return;
    }
    for (const property of keys) add(target, [property]);
  }
}

const SHORT_CIRCUIT_OPERATORS = new Set(['||', '&&', '??']);

/**
 * An operand an argument hands to the callee. A copied one reaches the callee as a shallow
 * copy. A nested one lies inside a container the argument builds, or comes out of a call;
 * `elements` marks one whose elements, not itself, are what lies there (a spread).
 */
interface PassedOperand {
  node: SyntaxNode;
  copied: boolean;
  nested: boolean;
  elements: boolean;
  /** A call picked it out of the operand, so it may lie inside it. */
  within: boolean;
}

/**
 * The bindings and member paths an argument hands to the callee BY REFERENCE: the
 * operand itself, a spread operand, and either side of a conditional or
 * short-circuit expression. A fresh container (`{ ...a }`, `{ k: a }`, `[a]`) is a
 * new object, but its slots hold the operands themselves, so each slot value counts.
 * A spread inside a literal copies the operand's slots: the copy is new, the values
 * in those slots are not. A call result may be, or hold, any operand the call was given.
 */
function passedOperands(arg: SyntaxNode | null): PassedOperand[] {
  const out: PassedOperand[] = [];
  collectPassed(arg, { copied: false, nested: false, elements: false, within: false }, out);
  return out;
}

type PassedContext = Pick<PassedOperand, 'copied' | 'nested' | 'elements' | 'within'>;

const INSIDE: PassedContext = { copied: false, nested: true, elements: false, within: false };
const CALLED: PassedContext = { ...INSIDE, within: true };
const COPIED_ELEMENTS: PassedContext = { ...INSIDE, copied: true, elements: true };
const COPIED_SLOTS: PassedContext = { ...INSIDE, copied: true };

/** What a member chain starts from: an identifier, or the expression that is not a member. */
function chainRoot(node: SyntaxNode): SyntaxNode | null {
  let current = unwrap(node);
  while (current && isMember(current)) current = unwrap(current.childForFieldName('object'));
  return current;
}

function collectPassed(arg: SyntaxNode | null, context: PassedContext, out: PassedOperand[]): void {
  const value = unwrap(arg);
  switch (value?.type) {
    case 'identifier':
      out.push({ node: value, ...context });
      break;
    case 'member_expression':
    case 'subscript_expression': {
      // A chain that starts at a call or a literal holds what that expression holds.
      const root = chainRoot(value);
      if (root?.type === 'identifier') out.push({ node: value, ...context });
      else collectPassed(root, { ...context, nested: true }, out);
      break;
    }
    case 'spread_element':
      // The elements of a spread operand, not the operand itself, reach the callee.
      collectPassed(value.namedChild(0), { ...context, nested: true, elements: true }, out);
      break;
    case 'object':
      for (const entry of value.namedChildren) collectObjectEntry(entry, out);
      break;
    case 'array':
      for (const element of value.namedChildren) collectArrayElement(element, out);
      break;
    case 'ternary_expression':
      collectPassed(value.childForFieldName('consequence'), context, out);
      collectPassed(value.childForFieldName('alternative'), context, out);
      break;
    case 'call_expression':
    case 'new_expression':
      collectCallResult(value, out);
      break;
    default:
      collectWrapped(value, context, out);
  }
}

/** The last of the nodes that is not a comment. */
function lastOperand(nodes: SyntaxNode[]): SyntaxNode | null {
  for (let i = nodes.length - 1; i >= 0; i--) if (!nodes[i].isExtra) return nodes[i];
  return null;
}

/** Expressions whose value is one of the values they are made of. */
function collectWrapped(
  value: SyntaxNode | undefined,
  context: PassedContext,
  out: PassedOperand[],
) {
  switch (value?.type) {
    case 'await_expression':
      collectPassed(value.namedChild(0), context, out);
      break;
    case 'sequence_expression':
      collectPassed(lastOperand(value.namedChildren), context, out);
      break;
    case 'assignment_expression':
      collectPassed(value.childForFieldName('right'), context, out);
      break;
    case 'binary_expression':
    case 'augmented_assignment_expression':
      // Only a short-circuit operator can hand over an operand: `a || b`, `a ??= b`.
      if (
        SHORT_CIRCUIT_OPERATORS.has(
          value.childForFieldName('operator')?.type.replace(/=$/, '') ?? '',
        )
      ) {
        collectPassed(value.childForFieldName('left'), context, out);
        collectPassed(value.childForFieldName('right'), context, out);
      }
  }
}

/** What a call returns may be or hold anything it was given: the receiver, the callee, the arguments. */
function collectCallResult(call: SyntaxNode, out: PassedOperand[]): void {
  const callee = unwrap(
    call.childForFieldName('function') ?? call.childForFieldName('constructor'),
  );
  if (callee && isMember(callee)) collectPassed(callee.childForFieldName('object'), CALLED, out);
  else collectPassed(callee, CALLED, out);
  for (const arg of callArguments(call)) collectPassed(arg, CALLED, out);
}

function collectArrayElement(element: SyntaxNode, out: PassedOperand[]): void {
  if (element.type === 'spread_element') collectPassed(element.namedChild(0), COPIED_ELEMENTS, out);
  else collectPassed(element, INSIDE, out);
}

function collectObjectEntry(entry: SyntaxNode, out: PassedOperand[]): void {
  if (entry.type === 'pair') collectPassed(entry.childForFieldName('value'), INSIDE, out);
  else if (entry.type === 'shorthand_property_identifier') out.push({ node: entry, ...INSIDE });
  else if (entry.type === 'spread_element') collectPassed(entry.namedChild(0), COPIED_SLOTS, out);
}

function callWrites(
  node: SyntaxNode,
  operands: Operands,
  add: RecordWrite,
  aliases: BarrierAlias[],
): void {
  const callee = unwrap(
    node.childForFieldName('function') ?? node.childForFieldName('constructor'),
  );
  const receiver = callee && unwrap(callee.childForFieldName('object'));
  const args = [...argumentsInOrder(callArguments(node))];
  const handed = receiver ? [receiver, ...args] : args;
  if (
    callee &&
    receiver?.type === 'identifier' &&
    receiver.text === 'Object' &&
    operands.external(receiver)
  ) {
    const method = callee.childForFieldName('property')?.text;
    if (method === 'freeze') return;
    // Any other target is handled like the callee of an unknown call, below.
    if (method === 'assign' && assignTargetKnown(args)) {
      assignWrites(args, operands, add);
      assignStores(args, operands, aliases);
      return;
    }
  }
  callStores(handed, operands, aliases);
  handedWrites(handed, add);
}

/** A callee may mutate any object it is handed, so record every one it may receive. */
function handedWrites(handed: SyntaxNode[], add: RecordWrite): void {
  for (const arg of handed) {
    for (const { node: operand, copied } of passedOperands(arg)) {
      // The callee changes a slot of the copy, not of the operand: only what lies below it is shared.
      if (copied) add(operand, [null], true);
      else {
        add(operand, [null]);
        // It may also reach whatever the operand's own slots hold, such as a validated object.
        add(operand, [], true);
      }
    }
  }
}

/**
 * `Object.assign(target, ...sources)` stores the own slots of each source into the target:
 * the entries of a literal under their names, any other source as a copy of its slots.
 */
function assignStores(args: SyntaxNode[], operands: Operands, aliases: BarrierAlias[]): void {
  const [first, ...sources] = args;
  const container = targetOf(first ?? null, operands);
  if (!container) return;
  for (const source of sources.map(unwrap)) {
    const entries =
      source?.type === 'object' ? literalEntries(source) : [{ node: source, copied: true }];
    for (const entry of entries) assignEntryStores(container, entry, operands, aliases);
  }
}

function assignEntryStores(
  container: Target,
  { node, copied }: { node: SyntaxNode | null; copied: boolean },
  operands: Operands,
  aliases: BarrierAlias[],
): void {
  if (!node) return;
  const slot = copied ? undefined : literalSlot(node, operands);
  if (slot === undefined && !copied) return;
  const value = copied ? node : (node.childForFieldName('value') ?? node);
  const into: Target = {
    binding: container.binding,
    path: slot === undefined ? container.path : [...container.path, slot],
  };
  for (const held of passedOperands(value)) {
    const origin = targetOf(held.node, operands);
    if (!origin) continue;
    if (copied && !container.path.length && !held.nested && !held.copied)
      aliases.push([
        container.binding,
        origin.binding,
        { path: origin.path, copiedExcept: [], store: true },
      ]);
    else storeAlias(into, held, !copied, operands, aliases);
  }
}

/**
 * A callee may keep any operand it is handed inside another one (`list.push(x)`,
 * `map.set(k, x)`, `register(o, x)`), so a later read through that other operand
 * can return it. The store has no statement of its own that defines the container, so
 * it counts wherever it stands in the function.
 */
function callStores(handed: SyntaxNode[], operands: Operands, aliases: BarrierAlias[]): void {
  const held = handed.flatMap(passedOperands);
  for (const container of held) {
    if (container.nested || container.copied) continue;
    const target = targetOf(container.node, operands);
    if (!target) continue;
    for (const value of held)
      if (value !== container) storeAlias(target, value, false, operands, aliases);
  }
}

/** Record that a slot of the container, or something below it, may hold the operand. */
function storeAlias(
  container: Target,
  held: PassedOperand,
  exact: boolean,
  operands: Operands,
  aliases: BarrierAlias[],
): void {
  const source = targetOf(held.node, operands);
  if (!source) return;
  const direct = exact && container.path.length === 1 && !held.nested && !held.copied;
  const access = direct ? { path: source.path } : reachAccess(source, held);
  aliases.push([
    container.binding,
    source.binding,
    { ...access, targetProperty: container.path[0] ?? null, store: true },
  ]);
}

/** The members a pattern writes: `a.b = v`, `[a.b] = list`, `({ k: a.b } = o)`. */
function memberTargets(pattern: SyntaxNode | null): SyntaxNode[] {
  const members: SyntaxNode[] = [];
  assignedMembers(pattern, (member) => members.push(member));
  return members;
}

/** The identifiers a pattern declares or assigns. A member target names none. */
function patternIdentifiers(pattern: SyntaxNode | null): SyntaxNode[] {
  switch (pattern?.type) {
    case 'identifier':
    case 'shorthand_property_identifier_pattern':
      return [pattern];
    case 'assignment_pattern':
    case 'object_assignment_pattern':
      return patternIdentifiers(pattern.childForFieldName('left'));
    case 'pair_pattern':
      return patternIdentifiers(pattern.childForFieldName('value'));
    case 'object_pattern':
    case 'array_pattern':
    case 'rest_pattern':
      return pattern.namedChildren.flatMap(patternIdentifiers);
    default:
      return [];
  }
}

/**
 * The pattern receives an operand that an expression hands over. One that is the value itself
 * is bound the way a path is; one held inside a container or a call result may sit at any
 * depth of it, so every identifier of the pattern may reach it.
 */
function bindHeld(
  pattern: SyntaxNode | null,
  held: PassedOperand,
  operands: Operands,
  aliases: BarrierAlias[],
  element = false,
): void {
  const source = targetOf(held.node, operands);
  if (!source) return;
  // A member target stores the value in a slot of its container.
  const target = unwrap(pattern);
  for (const member of memberTargets(target)) {
    const container = targetOf(member, operands);
    if (container) storeAlias(container, held, member === target && !element, operands, aliases);
  }
  if (!held.nested && !held.copied) {
    // A loop binds each element of the value, which is an unknown slot of it.
    const bound = element ? { ...source, path: [...source.path, null] } : source;
    bindPatternAliases(pattern, bound, operands, aliases);
    return;
  }
  for (const identifier of patternIdentifiers(pattern))
    aliases.push([operands.resolve(identifier), source.binding, reachAccess(source, held)]);
}

function bindPatternAliases(
  left: SyntaxNode | null,
  source: Target,
  operands: Operands,
  aliases: BarrierAlias[],
): void {
  switch (left?.type) {
    case 'identifier':
    case 'shorthand_property_identifier_pattern': {
      const target = operands.resolve(left);
      aliases.push(
        source.path.length
          ? [target, source.binding, { path: source.path }]
          : [target, source.binding],
      );
      break;
    }
    case 'assignment_pattern':
    case 'object_assignment_pattern':
      bindPatternAliases(left.childForFieldName('left'), source, operands, aliases);
      break;
    case 'object_pattern':
      bindObjectPatternAliases(left, source, operands, aliases);
      break;
    case 'array_pattern':
      bindArrayPatternAliases(left, source, operands, aliases);
  }
}

/**
 * Every element is an unknown index of the source array, which an index read also
 * resolves to. `...rest` is a new array that holds the other elements themselves.
 */
function bindArrayPatternAliases(
  pattern: SyntaxNode,
  source: Target,
  operands: Operands,
  aliases: BarrierAlias[],
): void {
  const element: Target = { binding: source.binding, path: [...source.path, null] };
  for (const entry of pattern.namedChildren) {
    if (entry.type === 'comment') continue;
    const rest = entry.type === 'rest_pattern' ? unwrap(entry.namedChild(0)) : null;
    if (rest?.type === 'identifier')
      aliases.push([
        operands.resolve(rest),
        source.binding,
        { path: source.path, copiedExcept: [] },
      ]);
    else bindPatternAliases(rest ?? entry, rest ? source : element, operands, aliases);
  }
}

const DEFAULT_PATTERNS = new Set(['assignment_pattern', 'object_assignment_pattern']);

/**
 * The default of `x = value` is what `x` holds when its slot is missing, whatever the
 * source of the pattern is, so it is read for every default in the pattern.
 */
function bindDefaults(
  pattern: SyntaxNode | null,
  operands: Operands,
  aliases: BarrierAlias[],
): void {
  if (!pattern) return;
  const defaults = pattern.descendantsOfType([...DEFAULT_PATTERNS]);
  if (DEFAULT_PATTERNS.has(pattern.type)) defaults.push(pattern);
  for (const entry of defaults)
    for (const held of passedOperands(entry.childForFieldName('right')))
      bindHeld(entry.childForFieldName('left'), held, operands, aliases);
}

/** The slot an object pattern entry reads, or null when its name is not a known string. */
function patternSlot(entry: SyntaxNode, operands: Operands): string | null {
  const key = entry.childForFieldName('key');
  const shorthand = entry.childForFieldName('left') ?? entry;
  return (key ? operands.key(key) : shorthand.text) ?? null;
}

function bindObjectPatternAliases(
  pattern: SyntaxNode,
  source: Target,
  operands: Operands,
  aliases: BarrierAlias[],
): void {
  const entries = pattern.namedChildren.filter((entry) => entry.type !== 'comment');
  const named = entries.filter((entry) => entry.type !== 'rest_pattern');
  for (const entry of named) {
    bindPatternAliases(
      entry.childForFieldName('value') ?? entry,
      { binding: source.binding, path: [...source.path, patternSlot(entry, operands)] },
      operands,
      aliases,
    );
  }
  // `...rest` is a new object that holds the other slots' values themselves. A slot that
  // cannot be named stays out of the excluded list, which only widens what is shared.
  const rest = unwrap(
    entries.find((entry) => entry.type === 'rest_pattern')?.namedChild(0) ?? null,
  );
  if (rest?.type !== 'identifier') return;
  const copiedExcept = named.map((entry) => patternSlot(entry, operands));
  aliases.push([
    operands.resolve(rest),
    source.binding,
    {
      path: source.path,
      copiedExcept: copiedExcept.filter((slot): slot is string => slot !== null),
    },
  ]);
}

/**
 * The slot an object literal entry defines: its name, null when the name cannot be read
 * (a computed key such as `[key]`), undefined when it defines none (a comment).
 */
function literalSlot(entry: SyntaxNode, operands: Operands): string | null | undefined {
  if (entry.type === 'shorthand_property_identifier') return entry.text;
  if (entry.type === 'comment') return undefined;
  const key = entry.childForFieldName('key') ?? entry.childForFieldName('name');
  return (key && operands.key(key)) ?? null;
}

/** An uncomputed `__proto__: value` sets the prototype: reads fall through to its slots. */
function isPrototypeSetter(entry: SyntaxNode, operands: Operands): boolean {
  const key = entry.childForFieldName('key');
  return (
    entry.type === 'pair' &&
    key !== null &&
    key.type !== 'computed_property_name' &&
    operands.key(key) === '__proto__'
  );
}

/** One entry of a fresh object: an own slot, or a value whose own slots are all copied. */
interface FreshEntry {
  node: SyntaxNode;
  copied: boolean;
}

function literalEntries(literal: SyntaxNode): FreshEntry[] {
  return literal.namedChildren.flatMap((entry): FreshEntry[] => {
    if (entry.type !== 'spread_element') return [{ node: entry, copied: false }];
    const inner = unwrap(entry.namedChildren.find((child) => !child.isExtra) ?? null);
    // Copying a literal copies its own slots, which are the entries it was written with.
    if (inner?.type === 'object') return literalEntries(inner);
    return [{ node: inner ?? entry, copied: true }];
  });
}

/** Where the value lies in the source: a spread hands over the elements of its operand. */
function heldPath(source: Target, held: PassedOperand): BarrierPath {
  return held.elements ? [...source.path, null] : source.path;
}

/** The alias access of a value that holds the operand at a depth this record cannot name. */
function reachAccess(source: Target, held: PassedOperand): BarrierAliasAccess {
  return {
    path: heldPath(source, held),
    reaches: true,
    ...(held.within && { within: true as const }),
  };
}

/** Record that `slot` of the target holds the operand, or something that lies below it. */
function operandAlias(
  target: number,
  slot: string | null,
  operand: PassedOperand,
  operands: Operands,
  aliases: BarrierAlias[],
): void {
  const source = targetOf(operand.node, operands);
  if (!source) return;
  // A container or a copy holds the operand at a depth this record cannot name.
  const exact = !operand.nested && !operand.copied;
  aliases.push([
    target,
    source.binding,
    exact
      ? { path: source.path, targetProperty: slot }
      : { ...reachAccess(source, operand), targetProperty: slot },
  ]);
}

/**
 * Where the value of one slot comes from; a null name stands for a slot that cannot be
 * named. A value that is not itself a path may still hold paths: `{ wrap: { data } }`,
 * `flag ? a : b`. Each of those can be reached through the slot, so the slot is recorded
 * as holding every one of them.
 */
function slotAliases(
  target: number,
  name: string | null,
  value: SyntaxNode,
  operands: Operands,
  aliases: BarrierAlias[],
): void {
  const direct = targetOf(value, operands);
  if (direct) {
    aliases.push([target, direct.binding, { path: direct.path, targetProperty: name }]);
    return;
  }
  for (const operand of passedOperands(value))
    operandAlias(target, name, operand, operands, aliases);
}

/** Whether the call is `Object.assign(...)` on the global object. */
function isObjectAssign(call: SyntaxNode, operands: Operands): boolean {
  const callee = unwrap(call.childForFieldName('function'));
  const receiver = callee && unwrap(callee.childForFieldName('object'));
  return (
    callee?.childForFieldName('property')?.text === 'assign' &&
    receiver?.type === 'identifier' &&
    receiver.text === 'Object' &&
    operands.external(receiver)
  );
}

/**
 * The entries a fresh object starts with, in order. `Object.assign({...}, a, {...})`
 * fills a literal the way `{..., ...a, ...}` does: each later source overrides the slots before it.
 */
function freshObjectEntries(
  right: SyntaxNode | null,
  operands: Operands,
): FreshEntry[] | undefined {
  if (right?.type === 'object') return literalEntries(right);
  if (right?.type !== 'call_expression' || !isObjectAssign(right, operands)) return undefined;
  const [target, ...sources] = callArguments(right).map(unwrap);
  if (target?.type !== 'object') return undefined;
  const entries = literalEntries(target);
  for (const source of sources) {
    // A spread argument list supplies an unknown number of sources.
    if (!source || source.type === 'spread_element') return undefined;
    if (source.type === 'object') entries.push(...literalEntries(source));
    else entries.push({ node: source, copied: true });
  }
  return entries;
}

/** The element after the ones before it: `start` when it is known, undefined once an earlier spread's length is not. */
type NextIndex = number | undefined;

/**
 * `...source` in an array literal: element j of the source lands at `start + j` of the
 * target. At the very start that is the source's own slot, anywhere else the offset is
 * not worth following and any slot of the target may hold any element.
 */
function spreadAliases(
  target: number,
  operand: SyntaxNode | null,
  start: NextIndex,
  operands: Operands,
  aliases: BarrierAlias[],
): void {
  for (const held of passedOperands(operand)) {
    const source = targetOf(held.node, operands);
    if (!source) continue;
    if (held.nested || held.copied)
      aliases.push([
        target,
        source.binding,
        { ...reachAccess(source, held), targetProperty: null },
      ]);
    else
      aliases.push([
        target,
        source.binding,
        start === 0
          ? { path: source.path, copiedExcept: [] }
          : { path: [...source.path, null], targetProperty: null },
      ]);
  }
}

/** Where the walk over an array literal stands: the next index, and whether an element is open. */
interface ArrayCursor {
  next: NextIndex;
  pending: boolean;
}

/** One part of an array literal: a comma, which closes an element or a hole, or an element. */
function arrayPart(
  part: SyntaxNode,
  cursor: ArrayCursor,
  target: number,
  operands: Operands,
  aliases: BarrierAlias[],
): void {
  if (part.type === ',') {
    if (!cursor.pending && cursor.next !== undefined) cursor.next++;
    cursor.pending = false;
    return;
  }
  if (!part.isNamed || part.type === 'comment') return;
  cursor.pending = true;
  if (part.type !== 'spread_element') {
    const name = cursor.next === undefined ? null : String(cursor.next);
    slotAliases(target, name, part, operands, aliases);
    if (cursor.next !== undefined) cursor.next++;
    return;
  }
  const spread = unwrap(part.namedChildren.find((child) => !child.isExtra) ?? null);
  if (spread?.type === 'array') {
    cursor.next = arrayAliases(target, spread, operands, aliases, cursor.next);
    return;
  }
  spreadAliases(target, spread, cursor.next, operands, aliases);
  cursor.next = undefined;
}

/**
 * An array literal holds its elements themselves: `[a]` makes slot 0 the object `a` names.
 * A hole takes an index, a spread of a literal contributes its elements in place, and
 * after any other spread the index of the next element is unknown.
 */
function arrayAliases(
  target: number,
  literal: SyntaxNode,
  operands: Operands,
  aliases: BarrierAlias[],
  start: NextIndex = 0,
): NextIndex {
  const cursor: ArrayCursor = { next: start, pending: false };
  for (const part of literal.children) arrayPart(part, cursor, target, operands, aliases);
  return cursor.next;
}

function collectAliases(
  left: SyntaxNode | null,
  right: SyntaxNode | null,
  operands: Operands,
  aliases: BarrierAlias[],
): void {
  if (left?.type === 'identifier' && right?.type === 'array') {
    arrayAliases(operands.resolve(left), right, operands, aliases);
    return;
  }
  const entries = left?.type === 'identifier' ? freshObjectEntries(right, operands) : undefined;
  if (!left || !entries) {
    for (const held of passedOperands(right)) bindHeld(left, held, operands, aliases);
    bindDefaults(left, operands, aliases);
    return;
  }
  literalAliases(operands.resolve(left), entries, operands, aliases);
}

/** The slots a fresh object starts with. The last writer of a slot wins, so read from the end. */
function literalAliases(
  target: number,
  entries: FreshEntry[],
  operands: Operands,
  aliases: BarrierAlias[],
): void {
  const overridden = new Set<string>();
  entries.reverse();
  for (const { node, copied } of entries) {
    if (copied) {
      copiedAliases(target, node, [...overridden], operands, aliases);
      continue;
    }
    const name = literalSlot(node, operands);
    if (name === undefined) continue;
    // A computed key may or may not name a slot written later, so it overrides nothing.
    if (name !== null && overridden.has(name)) continue;
    if (name !== null) overridden.add(name);
    const value = node.childForFieldName('value');
    if (isPrototypeSetter(node, operands))
      copiedAliases(target, value, [...overridden], operands, aliases);
    slotAliases(target, name, value ?? node, operands, aliases);
  }
}

/** The slots of `source` that a literal copies, except those a later entry replaces. */
function copiedAliases(
  target: number,
  source: SyntaxNode | null,
  replaced: string[],
  operands: Operands,
  aliases: BarrierAlias[],
): void {
  for (const held of passedOperands(source)) {
    const origin = targetOf(held.node, operands);
    if (!origin) continue;
    // A literal inside the spread operand holds the value at a depth this record cannot name.
    const access: BarrierAliasAccess =
      held.nested || held.copied
        ? { ...reachAccess(origin, held), targetProperty: null }
        : { path: origin.path, copiedExcept: replaced };
    aliases.push([target, origin.binding, access]);
  }
}

/**
 * Subscript keys written as a string literal with an escape, paired with the
 * name they denote. Nested functions are included: a literal's name does not
 * depend on where it stands.
 */
function escapedKeys(statement: SyntaxNode, operands: Operands): [string, string][] {
  const keys = new Map<string, string>();
  for (const escape of statement.descendantsOfType('escape_sequence')) {
    const literal = escape.parent;
    if (literal?.type !== 'string') continue;
    let index: SyntaxNode = literal;
    while (index.parent?.type === 'parenthesized_expression') index = index.parent;
    const subscript = index.parent;
    if (
      subscript?.type !== 'subscript_expression' ||
      subscript.childForFieldName('index')?.id !== index.id
    )
      continue;
    const name = operands.key(literal);
    if (name !== undefined) keys.set(literal.text, name);
  }
  return [...keys];
}

/** `for (const x of src)` binds `x` to each element of `src` itself. Keys of `for…in` are strings. */
function bindLoopAliases(
  loop: SyntaxNode,
  left: SyntaxNode | null,
  right: SyntaxNode | null,
  operands: Operands,
  aliases: BarrierAlias[],
): void {
  if (loop.childForFieldName('operator')?.type !== 'of') return;
  bindDefaults(left, operands, aliases);
  for (const held of passedOperands(right)) bindHeld(left, held, operands, aliases, true);
}

/** What one statement has recorded so far. */
interface Recorded {
  aliases: BarrierAlias[];
  writes: BarrierWrite[];
}

/** A recorder of the writes one node makes; every write it records ends where the node does. */
function writeRecorder(node: SyntaxNode, operands: Operands, writes: BarrierWrite[]): RecordWrite {
  const add: RecordWrite = (target, slots = [], inside = false) => {
    const ref = targetOf(target, operands);
    if (!ref) {
      // A chain that starts at a call or a literal writes into what that expression holds.
      for (const held of passedOperands(chainRoot(target))) add(held.node, [], true);
      return;
    }
    const path = [...ref.path, ...slots];
    if (inside && !path.length) path.push(null);
    const [first, ...tail] = path;
    writes.push({
      binding: ref.binding,
      ...(typeof first === 'string' && { property: first }),
      ...(tail.length && { tail }),
      ...(inside && { inside: true as const }),
      end: node.endIndex,
    });
  };
  return add;
}

/** The short-circuit operator of a logical assignment (`a ||= b`), if it is one. */
function isLogicalAssignment(node: SyntaxNode): boolean {
  const operator = node.childForFieldName('operator')?.type.replace(/=$/, '') ?? '';
  return SHORT_CIRCUIT_OPERATORS.has(operator);
}

/**
 * Record the effects the node itself has. Returns whether its children are still to be read:
 * a loop header reads its own parts, because only the header belongs to this CFG statement.
 */
function nodeEffects(
  node: SyntaxNode,
  operands: Operands,
  recorded: Recorded,
  visit: (node: SyntaxNode) => void,
): boolean {
  const { aliases, writes } = recorded;
  const add = writeRecorder(node, operands, writes);
  const assignment = (left: SyntaxNode | null, right: SyntaxNode | null): void => {
    const lhs = unwrap(left);
    collectAliases(lhs, unwrap(right), operands, aliases);
    assignedMembers(lhs, add);
  };
  const left = node.childForFieldName('left');
  switch (node.type) {
    case 'variable_declarator':
      assignment(node.childForFieldName('name'), node.childForFieldName('value'));
      break;
    case 'assignment_expression':
      assignment(left, node.childForFieldName('right'));
      break;
    case 'augmented_assignment_expression':
      // `a ||= b` leaves `a` holding either its old value or `b`.
      if (isLogicalAssignment(node)) assignment(left, node.childForFieldName('right'));
      else assignedMembers(left, add);
      break;
    case 'update_expression':
      assignedMembers(node.childForFieldName('argument'), add);
      break;
    case 'unary_expression':
      if (node.childForFieldName('operator')?.type === 'delete')
        assignedMembers(node.childForFieldName('argument'), add);
      break;
    case 'call_expression':
    case 'new_expression':
      callWrites(node, operands, add, aliases);
      break;
    case 'for_in_statement': {
      const right = node.childForFieldName('right');
      assignedMembers(left, add);
      bindLoopAliases(node, left, right, operands, aliases);
      if (left) visit(left);
      if (right) visit(right);
      return false;
    }
  }
  return true;
}

/** Collect operand identities while the statement AST and lexical binding table are available. */
export function readBarrierEffects(
  statement: SyntaxNode,
  operands: Operands,
): BarrierEffects | undefined {
  const recorded: Recorded = { aliases: [], writes: [] };
  function visit(node: SyntaxNode): void {
    if (operands.opaque(node)) return;
    if (nodeEffects(node, operands, recorded, visit))
      for (const child of node.namedChildren) visit(child);
  }
  visit(statement);
  const { aliases, writes } = recorded;
  const condition = simpleCondition(statement);
  const keys = escapedKeys(statement, operands);
  if (!condition && !aliases.length && !writes.length && !keys.length) return undefined;
  return {
    ...(condition ? { simpleCondition: true } : {}),
    ...(aliases.length ? { aliases } : {}),
    ...(writes.length ? { writes } : {}),
    ...(keys.length ? { keys } : {}),
  };
}
