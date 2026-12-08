import type { Range } from 'gitnexus-shared';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { collectModifierTexts } from '../../field-extractors/configs/helpers.js';

export type ArgumentValue = string | MemberExpression;
export type MemberExpression = {
  name: string;
  receiver?: ArgumentValue;
  // A bare receiver may name a static type when no value claims it.
  typeReceiver?: true;
  // Absent for a field or property read.
  args?: string[];
};

export type MemberType = { type: string; isStatic: boolean; isPublic: boolean };
export type ArgumentFacts = {
  calls: Record<string, (MemberExpression | null)[]>;
  declarations: Record<string, MemberType>;
};

export function positionKey(range: Range): string {
  return [range.startLine, range.startCol, range.endLine, range.endCol].join(':');
}

const ACCESS_MODIFIERS = new Set(['public', 'private', 'protected', 'internal']);

export function publicMember(node: SyntaxNode, modifiers: ReadonlySet<string>): boolean {
  if (modifiers.has('public')) return true;
  return (
    node.parent?.parent?.type === 'interface_declaration' &&
    ![...modifiers].some((modifier) => ACCESS_MODIFIERS.has(modifier))
  );
}

/** Keep member-result evidence private to overload arguments. The ordinary
 * receiver pipeline has independent rules for return-type propagation. */
export function captureMemberType(facts: ArgumentFacts, name: Range, node: SyntaxNode): void {
  if (node.namedChildren.some((child) => child?.type === 'explicit_interface_specifier')) return;
  let type = node.childForFieldName('returns') ?? node.childForFieldName('type');
  if (node.type === 'field_declaration') {
    type =
      node.namedChildren
        .find((child) => child?.type === 'variable_declaration')
        ?.childForFieldName('type') ?? null;
  }
  if (!type || (type.type !== 'predefined_type' && type.type !== 'identifier')) return;
  if (type.text === 'dynamic' || type.text === 'void') return;
  const modifiers = collectModifierTexts(node);
  // A const field could receive value-dependent constant conversions.
  if (modifiers.has('const') && (type.text === 'int' || type.text === 'long')) return;
  facts.declarations[positionKey(name)] = {
    type: type.text,
    isStatic: modifiers.has('static'),
    isPublic: publicMember(node, modifiers),
  };
}
