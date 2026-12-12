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

export function isPlatformRequest(callee: SyntaxNode | null, bindings: LexicalBindings) {
  const owner = callee?.childForFieldName('object');
  return (
    owner?.type === 'identifier' &&
    owner.text === 'wx' &&
    bindings.isGlobal(owner, 'wx') &&
    callee?.childForFieldName('property')?.text === 'request'
  );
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

/** For an options wrapper, accept options.url or a host-prefixed interpolation ending in it. */
export function forwardedOptions(options: SyntaxNode | undefined): SyntaxNode | undefined {
  if (options?.type === 'identifier') return options;
  if (options?.type !== 'object') return undefined;
  let path = optionValue(options, 'url');
  if (path?.type === 'template_string') {
    const parts = path.namedChildren;
    if (parts.length !== 2 || parts.some((p) => p.type !== 'template_substitution'))
      return undefined;
    const prefix = parts[0].namedChild(0);
    if (!['host', 'origin'].includes(prefix?.childForFieldName('property')?.text ?? ''))
      return undefined;
    path = parts[1].namedChild(0) ?? undefined;
  }
  const receiver = path?.childForFieldName('object');
  if (receiver?.type !== 'identifier' || path?.childForFieldName('property')?.text !== 'url')
    return undefined;
  // The verb is carried unchanged by an explicit assignment or spread.
  for (const field of options.namedChildren.reverse()) {
    if (field.type === 'spread_element')
      return field.namedChild(0)?.text === receiver.text ? receiver : undefined;
    if (field.type === 'comment') continue;
    const key = optionKey(field);
    if (key === undefined) return undefined;
    if (key === 'method')
      return field.childForFieldName('value')?.text === receiver.text + '.method'
        ? receiver
        : undefined;
  }
  return undefined;
}
