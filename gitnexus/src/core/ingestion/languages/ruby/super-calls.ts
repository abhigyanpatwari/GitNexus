import type { SyntaxNode } from '../../utils/ast-helpers.js';

/** A `super` keyword and the method definition whose next version it calls. */
export interface RubySuperCall {
  /** The `super` keyword. */
  readonly node: SyntaxNode;
  readonly methodName: string;
  /** Absent when the source does not show how many arguments are passed. */
  readonly arity?: number;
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
  /** Whether `defined?` only asks about the expression here and does not run it. */
  readonly asked: boolean;
}

const NO_CONTEXT: SuperContext = {
  owner: undefined,
  selfIsOwner: false,
  singleton: false,
  method: undefined,
  asked: false,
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

/**
 * Every `super` of a file that continues a method written directly in a class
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
  const pending: Array<{ node: SyntaxNode; context: SuperContext; outer: SuperContext }> = [
    { node: root, context: NO_CONTEXT, outer: NO_CONTEXT },
  ];
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { node, context, outer } = entry;
    const headers = (HEADER_FIELDS[node.type] ?? []).map(
      (field) => node.childForFieldName(field)?.id,
    );
    // `defined?(super.name)` runs `super`, because it needs the object to ask about.
    const receiverId =
      context.asked && node.type === 'call' ? node.childForFieldName('receiver')?.id : undefined;
    const children = (heredocBodies.get(node.id) ?? node).namedChildren;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]!;
      if (child.type === 'heredoc_body') continue; // Visited at its opener.
      const base = headers.includes(child.id) ? outer : context;
      const around = child.id === receiverId ? { ...base, asked: false } : base;
      if (child.type !== 'super') {
        pending.push({ node: child, context: innerContext(child, node, around), outer: around });
      } else if (around.method !== undefined && !around.asked) {
        const arity = superArity(child, node);
        calls.push({
          node: child,
          methodName: around.method,
          ...(arity !== undefined ? { arity } : {}),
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
        // A `def` inside a method of `class << self` is class-level too. The
        // recorded method facts do not say so, so nothing is claimed for it.
        owner: context.singleton ? undefined : context.owner,
        method: definedName(),
      };
    case 'singleton_method': {
      const onOwner = isOwner(node.childForFieldName('object'));
      return {
        ...NO_CONTEXT,
        owner: context.owner,
        selfIsOwner: onOwner,
        method: onOwner ? definedName() : undefined,
      };
    }
    case 'block':
    case 'do_block':
      return {
        ...NO_CONTEXT,
        asked: context.asked,
        method: METHOD_DEFINERS.has(parent.childForFieldName('method')?.text ?? '')
          ? undefined
          : context.method,
      };
    case 'unary':
      return node.child(0)?.type === 'defined?' ? { ...context, asked: true } : context;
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
