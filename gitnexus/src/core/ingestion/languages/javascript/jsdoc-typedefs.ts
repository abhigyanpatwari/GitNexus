import { EdgeConfidence, type Capture, type CaptureMatch, type Range } from 'gitnexus-shared';
import type { LanguageProvider } from '../../language-provider.js';
import { syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import { INTERSECTION_LIMIT } from '../typescript/projection-declarations.js';
import { JS_IDENT_PART } from '../typescript/identifiers.js';

// Accept only complete tags. Never infer a unique type from part of a union,
// example, optional field or nested property path.
const TYPE_TAG = new RegExp(
  String.raw`^[ \t]*(?:\*[ \t]*)?(@(typedef|property|prop)[ \t]*\{[ \t]*(${JS_IDENT_PART})((?:\[\])*)[ \t]*\}[ \t]+(${JS_IDENT_PART}))[ \t\r]*$`,
  'u',
);

function docTag(line: string, row: number, column: number) {
  const tag = TYPE_TAG.exec(line);
  if (!tag) return;
  const [, text, kind, type, suffix, name] = tag;
  function token(key: string, value: string, offset: number): Capture {
    const startCol = column + offset;
    const range = { startLine: row, startCol, endLine: row, endCol: startCol + value.length };
    return { name: key, text: value, range };
  }
  const offset = line.indexOf(type, line.indexOf('{') + 1);
  return {
    kind,
    name: token('@declaration.name', name, line.lastIndexOf(name)),
    type: token('@declaration.field-type', type + suffix, offset),
    ref: token('@reference.name', type, offset),
    anchor: token('@declaration.property', text, line.indexOf('@')),
  };
}

type Tag = NonNullable<ReturnType<typeof docTag>>;
export type DocType = {
  kind: 'binding';
  owner: SyntaxNode;
  range: Range;
  qualifiedName: string;
  head: Tag;
  fields: Tag[];
};

function docTags(doc: SyntaxNode) {
  const tags: Tag[] = [];
  const { row, column } = doc.startPosition;
  const seen = new Set<string>();
  for (const [index, line] of doc.text.slice(3, -2).split('\n').entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed === '*') continue;
    const tag = docTag(line, row + index + 1, index ? 0 : column + 3);
    if (!tag || tags.length > INTERSECTION_LIMIT) return;
    if ((tag.kind === 'typedef') !== (tags.length === 0)) return;
    if (seen.has(tag.name.text)) return;
    if (tags.length) seen.add(tag.name.text);
    tags.push(tag);
  }
  return tags;
}

export function localDocType(
  doc: SyntaxNode,
  alias: string,
  owner: SyntaxNode,
): DocType | undefined {
  if (!doc.text.includes('@typedef')) return;
  const [head, ...fields] = docTags(doc) ?? [];
  if (head?.name.text !== alias || head.type.text === alias) return;
  const object = head.type.text === 'Object' || head.type.text === 'object';
  if (object !== !!fields.length) return;
  const { startLine, startCol } = head.anchor.range;
  const range = { ...syntheticCapture('', doc, '').range, startLine, startCol };
  const qualifiedName =
    doc.parent?.type === 'program' ? alias : alias + '@' + startLine + ':' + startCol;
  return { kind: 'binding', owner, range, qualifiedName, head, fields };
}

export interface DocTypes {
  out: CaptureMatch[];
  filePath: string;
  project?: (capture: Capture, node: SyntaxNode) => CaptureMatch | undefined;
  typeRef: (token: Capture, owner: Range) => void;
}

// The structure hook runs after scope capture in the same worker. Carry
// only source evidence, without parsing the comment a second time.
const documented = new WeakMap<SyntaxNode['tree'], DocType[]>();

export function recordDocTypes(root: SyntaxNode, types: DocType[], context: DocTypes) {
  if (!types.length) return;
  documented.set(root.tree, types);
  const { out, typeRef } = context;
  for (const { head, qualifiedName, fields, range, owner } of types) {
    const alias = { ...head.anchor, range, name: '@declaration.type_alias' };
    out.push(
      { '@scope.class': { ...alias, name: '@scope.class' } },
      {
        '@declaration.type_alias': alias,
        '@declaration.name': head.name,
        '@declaration.qualified_name': {
          ...head.name,
          name: '@declaration.qualified_name',
          text: qualifiedName,
        },
        '@declaration.is-exported': {
          ...head.name,
          name: '@declaration.is-exported',
          text: 'false',
        },
      },
    );
    if (!fields.length) typeRef(head.ref, range);
    for (const field of fields) {
      out.push(
        {
          '@declaration.property': field.anchor,
          '@declaration.name': field.name,
          '@declaration.field-type': field.type,
        },
        {
          '@type-binding.name': { ...field.name, name: '@type-binding.name' },
          '@type-binding.class-field': {
            ...field.name,
            name: '@type-binding.class-field',
            text: '1',
          },
          '@type-binding.type': { ...field.type, name: '@type-binding.type' },
          ...context.project?.(field.type, owner),
        },
      );
      typeRef(field.ref, range);
    }
  }
}

function docMember(filePath: string, tag: Tag, qualified: string, at: Range, ownerId?: string) {
  const name = tag.name.text;
  const label = ownerId ? 'Property' : 'TypeAlias';
  const id = label + ':' + filePath + ':' + qualified;
  const sourceId = ownerId ?? 'File:' + filePath;
  const type = ownerId ? 'HAS_PROPERTY' : 'DEFINES';
  const declaredType = ownerId ? tag.type.text : undefined;
  return {
    node: {
      id,
      label,
      properties: {
        name,
        filePath,
        language: 'javascript',
        isExported: false,
        qualifiedName: qualified,
        startLine: at.startLine - 1,
        startColumn: at.startCol,
        endLine: at.endLine - 1,
        declaredType,
      },
    },
    symbol: { filePath, name, type: label, nodeId: id, ownerId, declaredType },
    edge: {
      id: type + ':' + sourceId + '->' + id,
      sourceId,
      targetId: id,
      type,
      confidence: ownerId ? EdgeConfidence.memberOwnership : EdgeConfidence.fileDefinition,
      reason: '',
    },
  };
}

export const synthesizeDocMembers: NonNullable<LanguageProvider['synthesizeStructureMembers']> = (
  tree,
  filePath,
) => {
  type Member = ReturnType<typeof docMember>;
  const nodes: Member['node'][] = [],
    symbols: Member['symbol'][] = [],
    relationships: Member['edge'][] = [];
  function add({ node, symbol, edge }: Member) {
    nodes.push(node);
    symbols.push(symbol);
    relationships.push(edge);
    return node.id;
  }
  for (const { head, fields, qualifiedName, range } of documented.get(tree) ?? []) {
    const owner = add(docMember(filePath, head, qualifiedName, range));
    for (const tag of fields) {
      const qualified = qualifiedName + '.' + tag.name.text;
      add(docMember(filePath, tag, qualified, tag.anchor.range, owner));
    }
  }
  return { nodes, symbols, relationships };
};
