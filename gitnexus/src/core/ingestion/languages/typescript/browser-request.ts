import type Parser from 'tree-sitter';
import type { LexicalBindings } from '../../route-extractors/lexical-bindings.js';
import { requestUrl } from './request-options.js';

/** Anchor a quoted URL to its first piece so each call matches only once. */
export const browserRequestQuery = `
(call_expression
  function: (member_expression
    object: (identifier) @route.transport (#eq? @route.transport "navigator")
    property: (property_identifier) @_beacon_fn (#eq? @_beacon_fn "sendBeacon"))
  arguments: (arguments . (comment)* .
    [(string . [(string_fragment) (escape_sequence)] @route.url)
     (template_string) @route.template_url]?)) @route.fetch

(call_expression
  function: (member_expression
    object: (member_expression
      object: (identifier) @route.transport (#match? @route.transport "^(window|globalThis)$")
      property: (property_identifier) @_beacon_nav (#eq? @_beacon_nav "navigator"))
    property: (property_identifier) @_beacon_fn (#eq? @_beacon_fn "sendBeacon"))
  arguments: (arguments . (comment)* .
    [(string . [(string_fragment) (escape_sequence)] @route.url)
     (template_string) @route.template_url]?)) @route.fetch

(new_expression
  constructor: (identifier) @route.transport (#eq? @route.transport "WebSocket")
  arguments: (arguments . (comment)* .
    [(string . [(string_fragment) (escape_sequence)] @route.url)
     (template_string) @route.template_url]?)) @route.ws @route.fetch
`;

/** Remove only a WebSocket origin. A path in a query or protocol argument is not a route. */
function webSocketPath(url: string, template: boolean): string {
  const origin = template
    ? /^(?:wss?|\$\{[^}]+\}):\/\/(?:[^/?#$]|\$\{[^}]+\})+(?=\/(?!\/))/i
    : /^wss?:\/\/[^/?#]+(?=\/(?!\/))/i;
  return url.replace(origin, '');
}

export function browserRequest(
  root: Parser.SyntaxNode,
  argument: Parser.SyntaxNode | undefined,
  bindings: LexicalBindings,
): { fetchURL: string; httpMethod: string } | undefined {
  if (!bindings.isGlobal(root, root.text)) return;
  // Decode the entire literal, including escapes on either side of a substitution.
  const literal = argument?.parent?.type === 'string' ? argument.parent : argument;
  const template = literal?.type === 'template_string';
  const socket = root.text === 'WebSocket';
  const url = literal && requestUrl(literal);
  const path = socket && url ? webSocketPath(url, template) : url;
  return {
    fetchURL: template && path ? '`' + path + '`' : (path ?? ''),
    httpMethod: socket ? 'GET' : 'POST',
  };
}
