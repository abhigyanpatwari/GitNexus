import type Parser from 'tree-sitter';
import { GoRouteBindings, type GoRouteBinding } from './route-bindings.js';
import { handlerDesignator } from '../../route-extractors/go-gin-echo.js';
import { stringLiteral } from '../../route-extractors/go-shared.js';
import { normalizeExtractedRoutePath } from '../../route-extractors/route-path.js';
import type { ExtractedDecoratorRoute, RouteHandlerReceiver } from '../../workers/parse-worker.js';

const verbs = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);

/** Kratos generates a group from a typed Server and registers a handler factory on it. */
export function extractKratosRoutes(tree: Parser.Tree, filePath: string, lineOffset: number) {
  const imports = tree.rootNode.namedChildren
    .filter((node) => node.type === 'import_declaration')
    .flatMap((node) => node.descendantsOfType('import_spec'));
  const transport = imports.find(
    (node) =>
      stringLiteral(node.childForFieldName('path')) ===
      'github.com/go-kratos/kratos/v2/transport/http',
  );
  if (!transport) return [];
  const alias = transport.childForFieldName('name')?.text ?? 'http';
  const bindings = new GoRouteBindings(tree.rootNode);
  const hints = new Map<GoRouteBinding, RouteHandlerReceiver | undefined>();
  const routes: ExtractedDecoratorRoute[] = [];
  for (const call of tree.rootNode.descendantsOfType('call_expression')) {
    const selector = call.childForFieldName('function');
    const verb = selector?.childForFieldName('field')?.text;
    const receiver = selector?.childForFieldName('operand');
    if (!verb || !verbs.has(verb) || receiver?.type !== 'identifier') continue;
    const group = bindings.lookup(receiver);
    if (!group || group.capturedWrite || group.values.length !== 1) continue;
    const initializer = group.values[0];
    const route = initializer?.childForFieldName('function');
    const server = route?.childForFieldName('operand');
    if (route?.childForFieldName('field')?.text !== 'Route' || server?.type !== 'identifier')
      continue;
    const binding = bindings.lookup(server);
    const type = binding?.type?.namedChild(0);
    if (
      !binding?.isInputParameter ||
      binding.values.length ||
      binding.capturedWrite ||
      binding.type?.type !== 'pointer_type' ||
      type?.childForFieldName('package')?.text !== alias ||
      type.childForFieldName('name')?.text !== 'Server'
    )
      continue;
    const prefix = stringLiteral(initializer?.childForFieldName('arguments')?.namedChild(0));
    const args = call
      .childForFieldName('arguments')
      ?.namedChildren.filter((n) => n.type !== 'comment');
    const path = stringLiteral(args?.[0]);
    if (prefix === null || path === null || !args?.[1]) continue;
    const handler =
      args[1].type === 'call_expression' ? args[1].childForFieldName('function') : args[1];
    routes.push({
      filePath,
      routePath: normalizeExtractedRoutePath(path, prefix),
      httpMethod: verb,
      decoratorName: verb,
      source: 'kratos-route',
      lineNumber: call.startPosition.row + lineOffset + 1,
      ...(handler && handlerDesignator(handler, bindings, hints)),
    });
  }
  return routes;
}
