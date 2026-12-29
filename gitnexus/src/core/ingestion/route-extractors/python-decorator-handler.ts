import { pythonStringLiteral } from '../languages/python/string-literal.js';
import type { SyntaxNode } from '../utils/ast-helpers.js';
import { normalizeRouteMethod } from './route-path.js';

/**
 * HTTP methods of an `@<app>.route(path, methods=[...])` decorator (#4873), or
 * `undefined` for a decorator whose name is the verb (`@app.post`).
 *
 * Without `methods` (or with `None`) the route answers GET, the framework's own
 * default. A value the file does not spell out, such as a variable or `**options`,
 * yields `*`: the route exists, but claiming a single verb for it would be a guess.
 * A list entry that is not a literal, or that the graph has no name for, such as
 * `PROPFIND`, adds `*` and keeps the methods around it.
 */
export function pythonDecoratorRouteMethods(
  decoratorNode: SyntaxNode,
): readonly string[] | undefined {
  const call = decoratorNode.namedChildren.find((child) => child.type === 'call');
  if (call?.childForFieldName('function')?.childForFieldName('attribute')?.text !== 'route')
    return undefined;

  const args = call.childForFieldName('arguments')?.namedChildren ?? [];
  const value = args
    .find(
      (arg) => arg.type === 'keyword_argument' && arg.childForFieldName('name')?.text === 'methods',
    )
    ?.childForFieldName('value');
  if (!value) return [args.some((arg) => arg.type === 'dictionary_splat') ? '*' : 'GET'];
  const methods = declaredMethods(value);
  return methods.length > 0 ? [...new Set(methods)] : ['*'];
}

/** Parts of an expression; Python allows a comment between any two of them. */
function partsOf(node: SyntaxNode): SyntaxNode[] {
  return node.namedChildren.filter((child) => child.type !== 'comment');
}

/** Methods of a `methods` value, with `*` for each part the file does not spell out. */
function declaredMethods(value: SyntaxNode): string[] {
  const parts = partsOf(value);
  switch (value.type) {
    case 'none':
      return ['GET'];
    case 'list':
    case 'tuple':
    case 'set':
      return parts.map(entryMethod);
    case 'parenthesized_expression':
      return parts.flatMap(declaredMethods);
    case 'binary_operator':
      return value.childForFieldName('operator')?.text === '+'
        ? parts.flatMap(declaredMethods)
        : ['*'];
    default:
      return ['*'];
  }
}

/** Method named by one entry of a list. An expression, even `"A" + "B"`, is not read. */
function entryMethod(entry: SyntaxNode): string {
  const [inner] = entry.type === 'parenthesized_expression' ? partsOf(entry) : [];
  return inner ? entryMethod(inner) : (normalizeRouteMethod(pythonStringLiteral(entry)) ?? '*');
}

/**
 * Return the function name attached to a Python decorator's immediate
 * `decorated_definition`; reject every other shape rather than climbing.
 */
export function pythonDecoratorRouteHandlerName(decoratorNode: SyntaxNode): string | undefined {
  const decorated = decoratorNode.parent;
  if (decorated === null || decorated.type !== 'decorated_definition') return undefined;

  // `async def` is still a `function_definition` in tree-sitter-python (the
  // `async` keyword is an anonymous child), so async handlers need no branch.
  const definition = decorated.childForFieldName('definition');
  if (!definition || definition.type !== 'function_definition') return undefined;

  const name = definition.childForFieldName('name')?.text;
  return name !== undefined && name.length > 0 ? name : undefined;
}
