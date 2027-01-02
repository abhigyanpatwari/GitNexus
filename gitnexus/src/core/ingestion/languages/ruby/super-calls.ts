import type { SyntaxNode } from '../../utils/ast-helpers.js';

/** A `super` keyword and the method definition whose next version it calls. */
export interface RubySuperCall {
  /** The `super` keyword. */
  readonly node: SyntaxNode;
  readonly methodName: string;
  /** Absent when the source does not show how many arguments are passed. */
  readonly arity?: number;
  /** `defined?(super)` asks whether that version exists and does not call it. */
  readonly asked?: true;
}

interface SuperContext {
  /** Name of the class or module that a `def` here adds a method to. */
  readonly owner: string | undefined;
  /** Whether `self` here is that class or module. */
  readonly selfIsOwner: boolean;
  /** Whether a `def` here adds a class-level method (`class << self`). */
  readonly singleton: boolean;
  /** Name of the method that a `super` here continues. */
  readonly method: string | undefined;
}

const NO_CONTEXT: SuperContext = {
  owner: undefined,
  selfIsOwner: false,
  singleton: false,
  method: undefined,
};

/** Parts of a definition that Ruby evaluates outside of its body. */
const HEADER_FIELDS: Readonly<Record<string, readonly string[]>> = {
  class: ['name', 'superclass'],
  module: ['name'],
  singleton_class: ['value'],
  singleton_method: ['object'],
};

/** Blocks that become the body of another method, so `super` is not this method's. */
const METHOD_DEFINERS: ReadonlySet<string> = new Set(['define_method', 'define_singleton_method']);

const UNCOUNTED_ARGUMENTS: ReadonlySet<string> = new Set([
  'splat_argument',
  'hash_splat_argument',
  'forward_argument',
  'block_argument',
  'pair',
]);

/** Operators that are not method calls. */
const LOGICAL_OPERATORS: ReadonlySet<string> = new Set(['&&', '||', 'and', 'or']);

/** What happens to an expression: it runs, `defined?` asks about it, or neither. */
type Evaluation = 'runs' | 'asked' | 'unused';

/**
 * How `child` is evaluated when `defined?` asks about its parent `node`. For a
 * call Ruby asks about the arguments and the receiver, and then runs the
 * receiver to look for the method. It asks about each part of an array, a hash
 * or a splat. Of anything else it runs nothing. This is the order of
 * `pm_compile_defined_expr0` in Ruby's prism_compile.c.
 */
function askedChild(node: SyntaxNode, child: SyntaxNode): Evaluation {
  const isField = (name: string): boolean => node.childForFieldName(name)?.id === child.id;
  switch (node.type) {
    case 'call':
      if (node.childForFieldName('block') !== null) return 'unused';
      if (isField('receiver')) return 'runs';
      // `super(…)` is asked about as a whole, without its arguments.
      return isField(node.childForFieldName('method')?.type === 'super' ? 'method' : 'arguments')
        ? 'asked'
        : 'unused';
    case 'binary':
      if (LOGICAL_OPERATORS.has(node.childForFieldName('operator')?.type ?? '')) return 'unused';
      return isField('left') ? 'runs' : 'asked';
    case 'unary':
      return node.child(0)?.type === 'defined?' ? 'unused' : 'runs';
    case 'element_reference':
      return isField('object') ? 'runs' : 'asked';
    case 'scope_resolution':
      return isField('scope') ? 'runs' : 'unused';
    case 'parenthesized_statements':
      return node.namedChildren.filter(({ type }) => type !== 'comment').length === 1
        ? 'asked'
        : 'unused';
    case 'argument_list':
    case 'array':
    case 'hash':
    case 'pair':
    case 'splat_argument':
    case 'hash_splat_argument':
      return 'asked';
    default:
      return 'unused';
  }
}

/**
 * Every `super` of a file that continues, or asks about, a method written directly in a class
 * or module body. A `def` inside a block (`Class.new do … end`,
 * `class_methods do … end`) belongs to a class the source does not name here,
 * and so does a `def` on another object; their `super` is left out.
 *
 * `heredocBodies` maps the id of each heredoc opener to its body. The body
 * runs where the opener stands, which can be another method than the one
 * around its text. A body without a known opener is left out.
 */
export function rubySuperCalls(
  root: SyntaxNode,
  heredocBodies: ReadonlyMap<number, SyntaxNode>,
): RubySuperCall[] {
  const calls: RubySuperCall[] = [];
  const pending: Array<{
    node: SyntaxNode;
    context: SuperContext;
    outer: SuperContext;
    asked: boolean;
  }> = [{ node: root, context: NO_CONTEXT, outer: NO_CONTEXT, asked: false }];
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { node, context, outer, asked } = entry;
    const headers = (HEADER_FIELDS[node.type] ?? []).map(
      (field) => node.childForFieldName(field)?.id,
    );
    const asks = node.type === 'unary' && node.child(0)?.type === 'defined?';
    const children = (heredocBodies.get(node.id) ?? node).namedChildren;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]!;
      if (child.type === 'heredoc_body') continue; // Visited at its opener.
      const evaluation = asked ? askedChild(node, child) : asks ? 'asked' : 'runs';
      if (evaluation === 'unused') continue;
      const around = headers.includes(child.id) ? outer : context;
      if (child.type !== 'super') {
        pending.push({
          node: child,
          context: innerContext(child, node, around),
          outer: around,
          asked: evaluation === 'asked',
        });
      } else if (around.method !== undefined) {
        const arity = superArity(child, node);
        calls.push({
          node: child,
          methodName: around.method,
          ...(arity !== undefined ? { arity } : {}),
          ...(evaluation === 'asked' ? { asked: true } : {}),
        });
      }
    }
  }
  return calls;
}

/** The context in the body of `node`, which stands in `context`. */
function innerContext(node: SyntaxNode, parent: SyntaxNode, context: SuperContext): SuperContext {
  const isOwner = (object: SyntaxNode | null): boolean =>
    object?.type === 'self' ? context.selfIsOwner : object?.text === context.owner;
  const definedName = (): string | undefined =>
    context.owner === undefined ? undefined : node.childForFieldName('name')?.text;
  switch (node.type) {
    case 'class':
    case 'module':
      return { ...NO_CONTEXT, owner: node.childForFieldName('name')?.text, selfIsOwner: true };
    case 'singleton_class':
      return isOwner(node.childForFieldName('value'))
        ? { ...NO_CONTEXT, owner: context.owner, singleton: true }
        : NO_CONTEXT;
    case 'method':
      return {
        ...NO_CONTEXT,
        // In `class << self` the class is `self`, and a `def` in here is class-level too.
        owner: context.owner,
        selfIsOwner: context.singleton,
        singleton: context.singleton,
        method: definedName(),
      };
    case 'singleton_method': {
      const onOwner = isOwner(node.childForFieldName('object'));
      return {
        ...NO_CONTEXT,
        owner: context.owner,
        selfIsOwner: onOwner,
        singleton: context.singleton,
        method: onOwner ? definedName() : undefined,
      };
    }
    case 'block':
    case 'do_block':
      return {
        ...NO_CONTEXT,
        method: METHOD_DEFINERS.has(parent.childForFieldName('method')?.text ?? '')
          ? undefined
          : context.method,
      };
    default:
      return context;
  }
}

/** `super` alone passes on the current arguments; `super(…)` passes what is written. */
function superArity(node: SyntaxNode, parent: SyntaxNode): number | undefined {
  if (parent.type !== 'call' || parent.childForFieldName('method')?.id !== node.id)
    return undefined;
  const list = parent.childForFieldName('arguments');
  if (list === null) return undefined;
  const given = list.namedChildren.filter((argument) => argument.type !== 'comment');
  return given.some((argument) => UNCOUNTED_ARGUMENTS.has(argument.type))
    ? undefined
    : given.length;
}
