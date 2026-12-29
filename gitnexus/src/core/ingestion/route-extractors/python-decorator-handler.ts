import { pythonStringLiteral } from '../languages/python/string-literal.js';
import type { SyntaxNode } from '../utils/ast-helpers.js';
import { normalizeRouteMethod } from './route-path.js';

/**
 * HTTP methods of an `@<app>.route(path, methods=[...])` decorator (#4873), or
 * `undefined` for a decorator whose name is the verb (`@app.post`).
 *
 * Without `methods` (or with `None`) the route answers GET, the framework's own
 * default. A value the file does not spell out, such as a variable, yields `*`:
 * the route exists, but claiming a single verb for it would be a guess.
 */
export function pythonDecoratorRouteMethods(
  decoratorNode: SyntaxNode,
): readonly string[] | undefined {
  const call = decoratorNode.namedChildren.find((child) => child.type === 'call');
  if (call?.childForFieldName('function')?.childForFieldName('attribute')?.text !== 'route')
    return undefined;

  const value = call
    .childForFieldName('arguments')
    ?.namedChildren.find(
      (arg) => arg.type === 'keyword_argument' && arg.childForFieldName('name')?.text === 'methods',
    )
    ?.childForFieldName('value');
  if (!value || value.type === 'none') return ['GET'];
  if (!['list', 'tuple', 'set'].includes(value.type)) return ['*'];

  const methods = new Set<string>();
  for (const element of value.namedChildren) {
    if (element.type === 'comment') continue;
    const literal = pythonStringLiteral(element);
    if (literal === undefined) return ['*'];
    const method = normalizeRouteMethod(literal);
    if (method !== undefined) methods.add(method);
  }
  return methods.size > 0 ? [...methods] : ['*'];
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
