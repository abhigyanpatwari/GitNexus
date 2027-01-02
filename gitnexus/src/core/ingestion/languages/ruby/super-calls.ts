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
  /** Name of the class or module whose body a `def` here adds a method to. */
  readonly owner: string | undefined;
  /** Name of the method that a `super` here continues. */
  readonly method: string | undefined;
}

const NO_CONTEXT: SuperContext = { owner: undefined, method: undefined };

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
 */
export function rubySuperCalls(root: SyntaxNode): RubySuperCall[] {
  const calls: RubySuperCall[] = [];
  const pending: Array<{ node: SyntaxNode; context: SuperContext }> = [
    { node: root, context: NO_CONTEXT },
  ];
  for (let entry = pending.pop(); entry !== undefined; entry = pending.pop()) {
    const { node, context } = entry;
    const children = node.namedChildren;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i]!;
      if (child.type !== 'super') {
        pending.push({ node: child, context: childContext(child, node, context) });
      } else if (context.method !== undefined) {
        const arity = superArity(child, node);
        calls.push({
          node: child,
          methodName: context.method,
          ...(arity !== undefined ? { arity } : {}),
        });
      }
    }
  }
  return calls;
}

function childContext(node: SyntaxNode, parent: SyntaxNode, context: SuperContext): SuperContext {
  switch (node.type) {
    case 'class':
    case 'module':
      return { owner: node.childForFieldName('name')?.text, method: undefined };
    case 'singleton_class':
      return node.childForFieldName('value')?.type === 'self'
        ? { owner: context.owner, method: undefined }
        : NO_CONTEXT;
    case 'method':
      return { owner: context.owner, method: definedName(node, context.owner) };
    case 'singleton_method': {
      const object = node.childForFieldName('object');
      const onOwner = object?.type === 'self' || object?.text === context.owner;
      return {
        owner: context.owner,
        method: onOwner ? definedName(node, context.owner) : undefined,
      };
    }
    case 'block':
    case 'do_block':
      return {
        owner: undefined,
        method: METHOD_DEFINERS.has(parent.childForFieldName('method')?.text ?? '')
          ? undefined
          : context.method,
      };
    default:
      return context;
  }
}

function definedName(method: SyntaxNode, owner: string | undefined): string | undefined {
  return owner === undefined ? undefined : method.childForFieldName('name')?.text;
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
