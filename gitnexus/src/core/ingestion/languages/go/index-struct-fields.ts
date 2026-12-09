import type { SyntaxNode } from '../../utils/ast-helpers.js';

export interface GoStructField {
  readonly name: string;
  readonly type: string;
  readonly embedded: boolean;
  /** Bytes of the tag, independent of the raw or interpreted literal spelling. */
  readonly tag?: string;
}

const ESCAPE_BYTES: Readonly<Record<string, number>> = {
  a: 7,
  b: 8,
  f: 12,
  n: 10,
  r: 13,
  t: 9,
  v: 11,
  '"': 34,
  '\\': 92,
};

function escapedBytes(escape: string): Buffer | undefined {
  const ch = escape[1];
  if (ESCAPE_BYTES[ch] !== undefined) return Buffer.from([ESCAPE_BYTES[ch]]);
  if (ch === 'x') return Buffer.from([Number.parseInt(escape.slice(2), 16)]);
  if (ch === 'u' || ch === 'U') {
    const value = Number.parseInt(escape.slice(2), 16);
    if (value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return;
    return Buffer.from(String.fromCodePoint(value));
  }
  const value = Number.parseInt(escape.slice(1), 8);
  if (value <= 255) return Buffer.from([value]);
}

function tagBytes(tag: string | undefined): string | undefined {
  if (!tag) return '';
  const content = tag.slice(1, -1);
  if (tag.startsWith('`')) return Buffer.from(content.replaceAll('\r', '')).toString('hex');
  const chunks: Buffer[] = [];
  const tokens =
    /[^\\]+|\\(?:x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|[0-7]{3}|[abfnrtv"\\])/gy;
  let pos = 0;
  while (pos < content.length) {
    const token = tokens.exec(content)?.[0];
    if (!token) return;
    const bytes = token.startsWith('\\') ? escapedBytes(token) : Buffer.from(token);
    if (!bytes) return;
    chunks.push(bytes);
    pos = tokens.lastIndex;
  }
  return Buffer.concat(chunks).toString('hex');
}

function namesOfField(field: SyntaxNode, type: SyntaxNode): string[] {
  const names = field.childrenForFieldName('name').map((id) => id.text);
  if (names.length) return names;
  const base = type.childForFieldName('type') ?? type;
  const name = base.childForFieldName('name') ?? base;
  return [name.text];
}

/** Expand grouped fields in declaration order. The embedded bit is part of Go type identity. */
export function goStructFields(type: SyntaxNode): GoStructField[] | undefined {
  const list = type.firstNamedChild;
  if (type.hasError || list?.type !== 'field_declaration_list') return;
  const fields: GoStructField[] = [];
  for (const field of list.namedChildren) {
    if (field.type !== 'field_declaration') continue;
    const fieldType = field.childForFieldName('type');
    if (!fieldType) return;
    const embedded = !field.childForFieldName('name');
    const pointer = embedded && field.children.some((c) => c.type === '*');
    const spelling = pointer ? '*' + fieldType.text : fieldType.text;
    const tag = tagBytes(field.childForFieldName('tag')?.text);
    for (const name of namesOfField(field, fieldType))
      fields.push({ name, type: spelling, embedded, tag });
  }
  return fields;
}
