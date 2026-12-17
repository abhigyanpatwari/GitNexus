import type Parser from 'tree-sitter';
import type { LexicalBindings } from '../../route-extractors/lexical-bindings.js';

/** The root is checked against lexical bindings before indexing the request. */
export const browserRequestQuery = `
(call_expression
  function: (member_expression
    object: (identifier) @route.transport (#eq? @route.transport "navigator")
    property: (property_identifier) @_beacon_fn (#eq? @_beacon_fn "sendBeacon"))
  arguments: (arguments . (comment)* .
    [(string (string_fragment) @route.url)
     (template_string) @route.template_url]?)) @route.fetch

(call_expression
  function: (member_expression
    object: (member_expression
      object: (identifier) @route.transport (#match? @route.transport "^(window|globalThis)$")
      property: (property_identifier) @_beacon_nav (#eq? @_beacon_nav "navigator"))
    property: (property_identifier) @_beacon_fn (#eq? @_beacon_fn "sendBeacon"))
  arguments: (arguments . (comment)* .
    [(string (string_fragment) @route.url)
     (template_string) @route.template_url]?)) @route.fetch

(new_expression
  constructor: (identifier) @route.transport (#eq? @route.transport "WebSocket")
  arguments: (arguments . (comment)* .
    [(string (string_fragment) @route.url)
     (template_string) @route.template_url]?)) @route.ws @route.fetch
`;

/** Remove only a WebSocket origin. A path in a query or protocol argument is not a route. */
function webSocketPath(url: string, template: boolean): string {
  const raw = template ? url.slice(1, -1) : url;
  const origin = template
    ? /^(?:wss?|\$\{[^}]+\}):\/\/(?:[^/?#$]|\$\{[^}]+\})+(?=\/(?!\/))/i
    : /^wss?:\/\/[^/?#]+(?=\/(?!\/))/i;
  const path = raw.replace(origin, '');
  return template ? '`' + path + '`' : path;
}

export function browserRequest(
  root: Parser.SyntaxNode,
  argument: Parser.SyntaxNode | undefined,
  bindings: LexicalBindings,
): { fetchURL: string; httpMethod: string } | undefined {
  if (!bindings.isGlobal(root, root.text)) return;
  const url =
    argument?.type === 'string_fragment' && argument.parent?.namedChildCount !== 1
      ? ''
      : (argument?.text ?? '');
  return root.text === 'WebSocket'
    ? { fetchURL: webSocketPath(url, argument?.type === 'template_string'), httpMethod: 'GET' }
    : { fetchURL: url, httpMethod: 'POST' };
}
