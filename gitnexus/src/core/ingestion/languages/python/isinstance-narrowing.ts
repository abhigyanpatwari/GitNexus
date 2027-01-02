/**
 * Types a parameter where an `isinstance` check has proven its class.
 *
 * Only a parameter that declares no class (`x`, `x: object`, `x: Any`) and is
 * never bound again is typed, so the proof holds wherever control flow makes
 * the check true. Each such region becomes one type binding that is confined
 * to it (`@type-binding.extent`).
 *
 * The file is walked once from the top: reading a node's parent costs its
 * depth, and a long `a and b and ...` chain is as deep as it is long.
 */
import type { CaptureMatch } from 'gitnexus-shared';
import { nodeToCapture, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import {
  decoratorNames,
  isBuiltinDescriptor,
  pythonValueBindingsInScope,
} from './builtin-descriptors.js';

const OPEN_ANNOTATIONS = new Set(['object', 'Any', 'typing.Any']);
const PARAMETERS = new Set(['typed_parameter', 'default_parameter', 'typed_default_parameter']);
/** Parents of a name that a class or an import binds. */
const CLASS_BINDERS = new Set(['class_definition', 'dotted_name', 'aliased_import']);
const JUMPS = new Set([
  'return_statement',
  'raise_statement',
  'continue_statement',
  'break_statement',
]);
/** Nodes with their own names: a check in one of them is not about the parameter. */
const INNER_SCOPES = new Set([
  'lambda',
  'class_definition',
  'list_comprehension',
  'set_comprehension',
  'dictionary_comprehension',
  'generator_expression',
]);

/** Code that runs only when a check is true: `within`, or the part of it after `after`. */
interface Region {
  readonly within: SyntaxNode;
  readonly after?: SyntaxNode;
}

const parts = (node: SyntaxNode | null): SyntaxNode[] =>
  node?.namedChildren.filter((child) => child.type !== 'comment') ?? [];

/** The bindings that `name` reads in `fn`: those of the nearest scope that has any. */
function visibleBindings(fn: SyntaxNode, name: string): readonly SyntaxNode[] {
  for (let scope: SyntaxNode | null = fn; scope !== null; scope = scope.parent) {
    if (scope.type !== 'function_definition' && scope.type !== 'module') continue;
    const bindings = pythonValueBindingsInScope(scope, name);
    if (bindings.length > 0) return bindings;
  }
  return [];
}

/** The type is a class by its own name, not a variable that holds some value. */
function namesClass(fn: SyntaxNode, type: SyntaxNode, shared: ReadonlySet<string>): boolean {
  let head = type;
  while (head.type === 'attribute' && head.firstNamedChild) head = head.firstNamedChild;
  if (head.type !== 'identifier' || shared.has(canonical(head.text))) return false;
  return visibleBindings(fn, head.text).every((binding) =>
    CLASS_BINDERS.has(binding.parent?.type ?? ''),
  );
}

/** `name` is a parameter of `fn` that declares no class and keeps its value. */
function isOpenParameter(fn: SyntaxNode, name: string): boolean {
  const [binding, ...others] = pythonValueBindingsInScope(fn, name);
  const parameters = fn.childForFieldName('parameters');
  if (!binding || others.length > 0 || parameters === null) return false;
  const plain = binding.parent?.id === parameters.id;
  const parameter = plain ? binding : binding.parent;
  if (parameter?.parent?.id !== parameters.id) return false;
  if (!plain && !PARAMETERS.has(parameter.type)) return false;
  const annotation = parameter.childForFieldName('type');
  if (annotation !== null && !OPEN_ANNOTATIONS.has(annotation.text)) return false;
  // `self` and `cls` already have the class of their method.
  const holder = fn.parent?.type === 'decorated_definition' ? fn.parent.parent : fn.parent;
  const isMethod = holder?.parent?.type === 'class_definition';
  if (!isMethod || parts(parameters)[0]?.id !== parameter.id) return true;
  return decoratorNames(fn).some((decorator) => isBuiltinDescriptor(fn, decorator, 'staticmethod'));
}

/** Python compares names in this form. */
const canonical = (name: string): string => name.normalize('NFKC');

/**
 * Names that another function can assign, through `global` or `nonlocal`: each name
 * itself, and `name@<function id>` for every function around a `nonlocal name`.
 */
function sharedNames(root: SyntaxNode): ReadonlySet<string> {
  const shared = new Set<string>();
  for (const statement of root.descendantsOfType(['global_statement', 'nonlocal_statement'])) {
    const names = statement.namedChildren.map((name) => canonical(name.text));
    for (const name of names) shared.add(name);
    if (statement.type === 'global_statement') continue;
    for (let scope = statement.parent; scope !== null; scope = scope.parent)
      if (scope.type === 'function_definition')
        for (const name of names) shared.add(`${name}@${scope.id}`);
  }
  return shared;
}

/** The suite always leaves the block around its statement. */
function jumpsOut(suite: SyntaxNode): boolean {
  const last = parts(suite).at(-1);
  return last !== undefined && JUMPS.has(last.type);
}

/** The condition that `node` tests, and what runs only when it is true or false. */
function testedCondition(
  node: SyntaxNode,
  parent: SyntaxNode,
): { condition: SyntaxNode; whenTrue?: Region; whenFalse?: Region } | undefined {
  if (node.type === 'conditional_expression') {
    const [yes, condition, no] = parts(node);
    return yes && condition && no
      ? { condition, whenTrue: { within: yes }, whenFalse: { within: no } }
      : undefined;
  }
  if (node.type === 'assert_statement') {
    const [condition] = parts(node);
    return condition && { condition, whenTrue: { within: parent, after: node } };
  }
  const condition = node.childForFieldName('condition');
  if (condition === null) return undefined;
  if (node.type === 'while_statement') {
    const body = node.childForFieldName('body');
    return body ? { condition, whenTrue: { within: body } } : undefined;
  }
  const body = node.childForFieldName('consequence');
  if (body === null) return undefined;
  const tested = { condition, whenTrue: { within: body } };
  const isElif = node.type === 'elif_clause';
  // The later arms run only when this condition is false.
  const chain = isElif ? parent : node;
  if (parts(chain).at(-1)?.id !== (isElif ? node.id : body.id))
    return { ...tested, whenFalse: { within: chain, after: body } };
  return !isElif && jumpsOut(body)
    ? { ...tested, whenFalse: { within: parent, after: node } }
    : tested;
}

/**
 * The calls that are true whenever `condition` has the value `holds`. With
 * `and` every operand is true when the whole is; with `or` every one is false
 * when the whole is. `operators` collects the operators that were opened.
 */
function provenCalls(condition: SyntaxNode, holds: boolean, operators?: Set<number>): SyntaxNode[] {
  const calls: SyntaxNode[] = [];
  const pending = [{ node: condition, value: holds }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { node, value } = next;
    if (node.type === 'call') {
      if (value) calls.push(node);
    } else if (node.type === 'not_operator' || node.type === 'parenthesized_expression') {
      const [inner] = parts(node);
      if (inner) pending.push({ node: inner, value: (node.type === 'not_operator') !== value });
    } else if (
      node.type === 'boolean_operator' &&
      (node.childForFieldName('operator')?.type === 'and') === value
    ) {
      operators?.add(node.id);
      for (const operand of parts(node)) pending.push({ node: operand, value });
    }
  }
  return calls;
}

/** The binding starts at the end of `@type-binding.resume`. */
function regionBinding(
  check: SyntaxNode,
  subject: SyntaxNode,
  type: SyntaxNode,
  { within, after }: Region,
): CaptureMatch {
  const resume = syntheticCapture('@type-binding.resume', after ?? within, '');
  const { startLine, startCol } = resume.range;
  return {
    // The parameter keeps its value and only its class becomes known, as for
    // an inferred write; an annotation would declare another variable.
    '@type-binding.alias': nodeToCapture('@type-binding.alias', check),
    '@type-binding.name': nodeToCapture('@type-binding.name', subject),
    '@type-binding.type': nodeToCapture('@type-binding.type', type),
    '@type-binding.resume': after
      ? resume
      : { ...resume, range: { startLine, startCol, endLine: startLine, endCol: startCol } },
    '@type-binding.extent': syntheticCapture('@type-binding.extent', within, ''),
  };
}

export function pythonIsinstanceBindings(root: SyntaxNode): CaptureMatch[] {
  const bindings: CaptureMatch[] = [];
  const shared = sharedNames(root);
  // Either can put another function behind the name `isinstance`.
  if (shared.has('isinstance') || root.descendantsOfType('wildcard_import').length > 0)
    return bindings;
  const open = new Map<string, boolean>();
  const isOpen = (fn: SyntaxNode, name: string): boolean => {
    const key = `${canonical(name)}@${fn.id}`;
    let known = open.get(key);
    if (known === undefined) {
      known =
        !shared.has(key) &&
        isOpenParameter(fn, name) &&
        visibleBindings(fn, 'isinstance').length === 0;
      open.set(key, known);
    }
    return known;
  };
  const bind = (fn: SyntaxNode, call: SyntaxNode, region: Region): void => {
    if (call.childForFieldName('function')?.text !== 'isinstance') return;
    const [subject, type, ...rest] = parts(call.childForFieldName('arguments'));
    if (subject?.type !== 'identifier' || !type || rest.length > 0) return;
    if (isOpen(fn, subject.text) && namesClass(fn, type, shared))
      bindings.push(regionBinding(call, subject, type, region));
  };

  const opened = new Set<number>();
  const pending: { node: SyntaxNode; parent: SyntaxNode; fn?: SyntaxNode }[] = [
    { node: root, parent: root },
  ];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { node, parent, fn } = next;
    if (fn !== undefined) {
      if (node.type === 'boolean_operator' && !opened.has(node.id)) {
        // The later operands of the widest such expression run only after the check.
        const holds = node.childForFieldName('operator')?.type === 'and';
        for (const call of provenCalls(node, holds, opened))
          if (call.endIndex < node.endIndex) bind(fn, call, { within: node, after: call });
      }
      const tested = testedCondition(node, parent);
      if (tested?.whenTrue)
        for (const call of provenCalls(tested.condition, true)) bind(fn, call, tested.whenTrue);
      if (tested?.whenFalse)
        for (const call of provenCalls(tested.condition, false)) bind(fn, call, tested.whenFalse);
    }
    const body = node.type === 'function_definition' ? node.childForFieldName('body') : null;
    const childFn = INNER_SCOPES.has(node.type) ? undefined : fn;
    for (const child of node.namedChildren)
      pending.push({ node: child, parent: node, fn: child.id === body?.id ? node : childFn });
  }
  return bindings;
}
