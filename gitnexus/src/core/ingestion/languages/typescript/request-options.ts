import type { SyntaxNode } from 'tree-sitter';
import type { LexicalBindings } from '../../route-extractors/lexical-bindings.js';
import { decodeIdentifierEscapes, decodeStringLiteral } from '../../utils/ecmascript-literals.js';

/** Compare the runtime property name, including escaped and shorthand overrides. */
export function optionKey(field: SyntaxNode): string | undefined {
  const key =
    field.type === 'shorthand_property_identifier'
      ? field
      : (field.childForFieldName('key') ?? field.childForFieldName('name'));
  if (!key || key.type === 'computed_property_name') return undefined;
  return key.type === 'string'
    ? (decodeStringLiteral(key.text) ?? undefined)
    : decodeIdentifierEscapes(key.text);
}

export function isGlobalName(
  node: SyntaxNode | null | undefined,
  name: string,
  bindings: LexicalBindings,
) {
  return (
    node?.type === 'identifier' &&
    decodeIdentifierEscapes(node.text) === name &&
    bindings.isGlobal(node, name) &&
    (node.text === name || bindings.isGlobal(node, node.text))
  );
}

export function isPlatformRequest(callee: SyntaxNode | null, bindings: LexicalBindings) {
  const property = callee?.childForFieldName('property');
  return (
    !!property &&
    decodeIdentifierEscapes(property.text) === 'request' &&
    isGlobalName(callee?.childForFieldName('object'), 'wx', bindings)
  );
}

export function requestLiteral(value: SyntaxNode | undefined): string | undefined {
  if (
    value?.type === 'string' ||
    (value?.type === 'template_string' &&
      !value.namedChildren.some((part) => part.type === 'template_substitution'))
  )
    return decodeStringLiteral(value.text) ?? undefined;
  return undefined;
}

/** Cook template text while keeping each substitution as a route placeholder. */
export function requestUrl(value: SyntaxNode): string | undefined {
  if (value.type !== 'template_string') return requestLiteral(value);
  let url = '';
  for (const part of value.namedChildren) {
    if (part.type === 'template_substitution') {
      url += part.text;
      continue;
    }
    const decoded = decodeStringLiteral('`' + part.text + '`');
    if (decoded === null) return undefined;
    url += decoded;
  }
  return url;
}

/** Read the effective literal property; a later spread/computed key may overwrite it. */
export function optionValue(options: SyntaxNode, name: string): SyntaxNode | undefined {
  for (let i = options.namedChildCount - 1; i >= 0; i--) {
    const field = options.namedChild(i);
    if (!field) continue;
    if (field.type === 'comment') continue;
    const key = optionKey(field);
    if (key === undefined) break;
    if (key === name) {
      if (field.type === 'shorthand_property_identifier') return field;
      return field.childForFieldName('value') ?? undefined;
    }
  }
  return undefined;
}

/** Accept options.url or a host-prefixed interpolation ending in it. */
function urlReceiver(options: SyntaxNode): SyntaxNode | undefined {
  let path = optionValue(options, 'url');
  if (path?.type === 'template_string') {
    const parts = path.namedChildren;
    if (parts.length !== 2 || parts.some((p) => p.type !== 'template_substitution'))
      return undefined;
    const prefix = parts[0].namedChild(0);
    const property = prefix?.childForFieldName('property');
    if (!property || !['host', 'origin'].includes(decodeIdentifierEscapes(property.text)))
      return undefined;
    path = parts[1].namedChild(0) ?? undefined;
  }
  const receiver = path?.childForFieldName('object');
  const key = path?.childForFieldName('property');
  if (receiver?.type !== 'identifier' || !key || decodeIdentifierEscapes(key.text) !== 'url')
    return undefined;
  return receiver;
}

function explicitMethod(
  value: SyntaxNode | undefined,
  receiver: SyntaxNode,
  initializer: (identifier: SyntaxNode) => SyntaxNode | undefined,
) {
  const source = value?.childForFieldName('object');
  const property = value?.childForFieldName('property');
  if (
    source?.text === receiver.text &&
    property &&
    decodeIdentifierEscapes(property.text) === 'method'
  )
    return { receiver };
  const method = requestLiteral(resolveOption(value, initializer))?.toUpperCase();
  return method === undefined ? undefined : { receiver, method };
}

/** Keep a proven verb override separate from a pass-through of the caller's verb. */
export function forwardedOptions(
  options: SyntaxNode | undefined,
  initializer: (identifier: SyntaxNode) => SyntaxNode | undefined,
): { receiver: SyntaxNode; method?: string } | undefined {
  if (options?.type === 'identifier') return { receiver: options };
  if (options?.type !== 'object') return undefined;
  const receiver = urlReceiver(options);
  if (!receiver) return undefined;
  for (const field of options.namedChildren.reverse()) {
    if (field.type === 'spread_element')
      return field.namedChild(0)?.text === receiver.text ? { receiver } : undefined;
    if (field.type === 'comment') continue;
    const key = optionKey(field);
    if (key === undefined) return undefined;
    if (key === 'method')
      return explicitMethod(optionValue(options, 'method'), receiver, initializer);
  }
  return undefined;
}

export function resolveOption(
  value: SyntaxNode | undefined,
  initializer: (identifier: SyntaxNode) => SyntaxNode | undefined,
) {
  return value?.type === 'shorthand_property_identifier' || value?.type === 'identifier'
    ? initializer(value)
    : value;
}
