import {
  EdgeConfidence,
  makeScopeId,
  type ParsedFile,
  type Capture,
  type CaptureMatch,
  type Range,
  type TypeParameter,
} from 'gitnexus-shared';
import { appliedTypeParameter, tsAppliedName } from '../typescript/interpret.js';
import type { LanguageProvider } from '../../language-provider.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';
import { INTERSECTION_LIMIT } from '../typescript/projection-declarations.js';
import { JS_IDENT_PART } from '../typescript/identifiers.js';
import { declarationScope } from '../typescript/module-kind.js';
import type { TypeProjections } from '../typescript/type-projections.js';
import { parseJsUnionArms, stripOuterBalancedParens } from './union-receiver.js';

// Keep a property tag indivisible. A prefix of a union or property path
// cannot establish a unique field type.
const TYPE_NAME = new RegExp(String.raw`^(${JS_IDENT_PART})(?:\[\])*$`, 'u');
export type InlineRecordMember = {
  path: readonly string[];
  type: string;
  typeStart?: number;
  optional?: boolean;
  record?: { start: number; text: string };
};

// An applied argument can be an array of another documented type.
function argumentName(text: string) {
  const end = text.lastIndexOf('>') + 1;
  if (!end) return TYPE_NAME.exec(text)?.[1];
  if (/^(?:\[\])*$/u.test(text.slice(end))) return tsAppliedName(text.slice(0, end));
}

/** Arguments are scoped at the application, defaults at the declaration. */
export function docArgument(parameters: readonly TypeParameter[], spelling: string, field: string) {
  const type = TYPE_NAME.exec(field)?.[1];
  if (!type) return;
  const argument = appliedTypeParameter(parameters, spelling, type);
  if (argument === null) return null;
  if (!argument) return;
  const name = argumentName(argument.text);
  if (!name) return null;
  return { text: argument.text + field.slice(type.length), name, defaulted: argument.defaulted };
}

type Location = (offset: number, text: string) => Range;
function token(name: string, text: string, range: Range): Capture {
  return { name, text, range };
}

type FieldType = { range: Range; ref?: Capture; additional?: Capture[]; optional?: boolean };

function docTag(
  text: string,
  name: string,
  type: string,
  anchor: Range,
  at: Range,
  field: FieldType,
  path = name,
) {
  const ref = TYPE_NAME.exec(type)?.[1] ?? type;
  return {
    path,
    name: token('@declaration.name', name, at),
    type: token('@declaration.field-type', type, field.range),
    ref:
      field.ref ??
      token('@reference.name', ref, { ...field.range, endCol: field.range.startCol + ref.length }),
    ...(field.additional && { additional: field.additional }),
    ...(field.optional && { optional: true }),
    anchor: token('@declaration.property', text, anchor),
  };
}

type Tag = ReturnType<typeof docTag> & { record?: Range };
export type DocType = {
  kind: 'binding';
  owner: SyntaxNode;
  range: Range;
  qualifiedName: string;
  head: Tag;
  fields: Tag[];
  callback?: { parameters: Tag[]; range: Range };
  templates?: { parameters: TypeParameter[]; list: string; references: Capture[] };
};

const PARAMETER_TAG = new RegExp(
  String.raw`@(?:param|arg(?:ument)?)\s*\{\s*(${JS_IDENT_PART}(?:\[\])*)\s*\}\s+(${JS_IDENT_PART})(?=\s|$)`,
  'uy',
);
const RESULT_TAG = new RegExp(String.raw`@returns?\s*\{\s*(${JS_IDENT_PART})\s*\}$`, 'u');

type ReadTag = (
  text: string,
  start: number,
) =>
  | {
      type: string;
      path: string;
      end: number;
      optionalEnd?: number;
      members?: InlineRecordMember[];
    }
  | undefined;
const readCallbackParameter: ReadTag = (text, start) => {
  PARAMETER_TAG.lastIndex = start;
  const tag = PARAMETER_TAG.exec(text);
  if (tag) return { type: tag[1], path: tag[2], end: PARAMETER_TAG.lastIndex };
};

// An object tag owns only consecutive dotted children. Extend its scope
// through the last child's name so each nested tag remains in source order.
function attachProperty(entry: Tag, parents: Tag[], split: number) {
  const { path, name, type } = entry;
  let nearest = parents.at(-1);
  while (nearest && !path.startsWith(nearest.path + '.')) {
    parents.pop();
    nearest = parents.at(-1);
  }
  if (split >= 0 && nearest?.path !== path.slice(0, split)) return false;
  for (const parent of parents) {
    const { endLine: startLine, endCol: startCol } = parent.name.range;
    const { endLine, endCol } = name.range;
    parent.record = { startLine, startCol, endLine, endCol };
  }
  if (type.text === 'Object' || type.text === 'object') parents.push(entry);
  return true;
}

const TYPE_TOKEN = new RegExp(JS_IDENT_PART, 'gu');

// Keep the complete annotation and locate each named arm at its own token.
function docFieldType(
  type: string,
  start: number,
  location: Location,
  record: boolean,
  optional = false,
): FieldType | undefined {
  const range = location(start, type);
  if (record || TYPE_NAME.test(type)) return { range, optional };
  const arms = parseJsUnionArms(type);
  if (
    !arms?.length ||
    arms.length > INTERSECTION_LIMIT ||
    !arms.every((arm) => TYPE_NAME.test(arm))
  )
    return;
  let ref: Capture | undefined;
  let additional: Capture[] | undefined;
  for (const match of type.matchAll(TYPE_TOKEN)) {
    if (!arms.includes(match[0])) continue;
    const named = token('@reference.name', match[0], location(start + match.index, match[0]));
    if (!ref) ref = named;
    else {
      additional ??= [];
      additional.push(named);
    }
  }
  if (ref && 1 + (additional?.length ?? 0) === arms.length)
    return { range, ref, additional, optional };
}

function docTags(text: string, start: number, location: Location, readTag: ReadTag) {
  const tags: Tag[] = [];
  const parents: Tag[] = [];
  while (start < text.length) {
    if (/\s/u.test(text[start])) {
      start++;
      continue;
    }
    const tag = readTag(text, start);
    if (!tag) return;
    const { type, path, end, members } = tag;
    const raw = text.slice(start, end);
    const anchor = location(start, raw.slice(0, raw.indexOf('{')).trimEnd());
    const offset = start + raw.indexOf(type, raw.indexOf('{') + 1);
    const field = docFieldType(type, offset, location, !!members, tag.optionalEnd !== undefined);
    if (!field) return;
    const children = members && inlineFields(type, offset, members, location);
    if (members && !children?.length) return;
    const split = path.lastIndexOf('.');
    const name = path.slice(split + 1);
    const at = location((tag.optionalEnd ?? end) - name.length, name);
    const entry = docTag(
      raw,
      name,
      type,
      { ...anchor, endLine: at.endLine, endCol: at.endCol },
      at,
      field,
      path,
    );
    if (!attachProperty(entry, parents, split)) return;
    tags.push(entry, ...(children ?? []));
    if (tags.length > INTERSECTION_LIMIT) return;
    start = end;
  }
  return tags;
}

function inlineFields(
  value: string,
  start: number,
  members: InlineRecordMember[],
  location: Location,
) {
  if (members.length > INTERSECTION_LIMIT) return;
  const fields: Tag[] = [];
  for (const member of members) {
    const { path, record } = member;
    const typeStart = record?.start ?? member.typeStart;
    const type = record?.text ?? member.type;
    if (typeStart === undefined || (member.optional && record)) return;
    const name = path.at(-1);
    if (name === undefined) return;
    const nameStart = value.lastIndexOf(name, typeStart - 1);
    const at = location(start + nameStart, name);
    const field = docFieldType(type, start + typeStart, location, !!record, member.optional);
    if (!field) return;
    const anchor = { ...at, endLine: field.range.endLine, endCol: field.range.endCol };
    fields.push(
      docTag(
        value.slice(nameStart, typeStart + type.length),
        name,
        type,
        anchor,
        at,
        field,
        path.join('.'),
      ),
    );
  }
  return fields;
}

type AliasHeader = {
  text: string;
  location: Location;
  range: Range;
  templates?: DocType['templates'];
};

function aliasDeclaration(doc: SyntaxNode, alias: string, owner: SyntaxNode, header: AliasHeader) {
  const { range, templates } = header;
  const { startLine, startCol } = range;
  const qualifiedName =
    doc.parent?.type === 'program' ? alias : alias + '@' + startLine + ':' + startCol;
  return { kind: 'binding' as const, owner, range, qualifiedName, templates };
}

/** A callback describes the result of invoking a value. It supplies no implementation. */
export function localCallback(
  doc: SyntaxNode,
  alias: string,
  owner: SyntaxNode,
  header: AliasHeader,
): DocType | undefined {
  const { text, location, range } = header;
  const afterTag = '@callback'.length;
  const nameStart = text.indexOf(alias, afterTag);
  const tail = nameStart + alias.length;
  if (
    nameStart < 0 ||
    !/^\s+$/u.test(text.slice(afterTag, nameStart)) ||
    (tail < text.length && !/\s/u.test(text[tail]))
  )
    return;
  const result = RESULT_TAG.exec(text);
  const declaration = aliasDeclaration(doc, alias, owner, header);
  const at = location(nameStart, alias);
  const callback = docTags(text.slice(0, result?.index), tail, location, readCallbackParameter);
  if (!callback) return;
  if (new Set(callback.map((p) => p.name.text)).size !== callback.length) return;
  // Without parameters or an explicit result, TS places an empty signature
  // at the end of the tag. The next tag cannot supply a result type.
  const first = callback[0]?.anchor.range ?? (result && location(result.index, '@return'));
  const signature = {
    ...range,
    startLine: first?.startLine ?? range.endLine,
    startCol: first?.startCol ?? range.endCol,
  };
  const field = result
    ? location(result.index + result[0].lastIndexOf(result[1]), result[1])
    : signature;
  const head = docTag(text.slice(0, tail), alias, result?.[1] ?? '', range, at, { range: field });
  return {
    ...declaration,
    head,
    fields: [],
    callback: { parameters: callback, range: signature },
  };
}

export function localDocType(
  doc: SyntaxNode,
  alias: string,
  owner: SyntaxNode,
  syntax: AliasHeader & {
    group: { content: string; end: number };
    members?: InlineRecordMember[];
    readPropertyTag: ReadTag;
  },
): DocType | undefined {
  const { text, group, location, members } = syntax;
  const { content: written, end } = group;
  const content = written.replace(/^[?!]\s*/u, '');
  const nameStart = text.indexOf(alias, end);
  if (nameStart < 0 || !/^\s+$/u.test(text.slice(end, nameStart)) || alias === content) return;
  const declaration = aliasDeclaration(doc, alias, owner, syntax);
  const offset = text.indexOf(content, '@typedef'.length + 1);
  const type = location(offset, content);
  const fields = members && inlineFields(content, offset, members, location);
  const at = location(nameStart, alias);
  const tail = nameStart + alias.length;
  const object = tail < text.length && (content === 'Object' || content === 'object');
  const tagged = object ? docTags(text, tail, location, syntax.readPropertyTag) : fields;
  if (object || members) {
    if (!tagged?.length || new Set(tagged.map((field) => field.path)).size !== tagged.length)
      return;
  } else if (content !== '*' && !TYPE_NAME.test(content)) return;
  if (!object && text.slice(tail).trim()) return;
  const head = docTag(text.slice(0, tail), alias, content, declaration.range, at, { range: type });
  return { ...declaration, head, fields: tagged ?? [] };
}

export interface DocTypes {
  projections?: TypeProjections;
  out: CaptureMatch[];
  filePath: string;
  project?: (capture: Capture, node: SyntaxNode) => CaptureMatch | undefined;
  typeRef: (token: Capture, owner: Range) => void;
}

// The structure hook runs after scope capture in the same worker. Carry
// only source evidence, without parsing the comment a second time.
const documented = new WeakMap<SyntaxNode['tree'], DocType[]>();

function recordAliasType(type: DocType, next: Range | undefined, context: DocTypes) {
  const { head, range, callback, templates } = type;
  if (head.ref.text) context.typeRef(head.ref, range);
  const key = range.startLine + ':' + range.startCol;
  if (callback) {
    // A zero-width signature on a shared boundary has two possible parents.
    // Keep its alias without putting the function inside the next declaration.
    if (
      !head.type.text &&
      !callback.parameters.length &&
      next?.startLine === range.endLine &&
      next.startCol === range.endCol
    )
      return;
    for (const p of callback.parameters) context.typeRef(p.ref, range);
    context.out.push({
      '@scope.function': token('@scope.function', head.name.text, callback.range),
    });
    context.projections ??= {};
    context.projections[key] = {
      kind: 'signature',
      range: callback.range,
      parameters: callback.parameters.map((p) => p.name.text),
      result: head.type.text || undefined,
    };
  } else if (!templates && head.type.text === head.ref.text) {
    context.projections ??= {};
    context.projections[key] = { kind: 'alias', type: head.ref.text };
  }
}

// The same property declaration drives optional reads and guarded writes.
function recordFieldShape({ range, fields }: DocType, context: DocTypes) {
  let nonRequired: string[] | undefined;
  let nullable = false;
  let members = 0;
  for (const field of fields) {
    if (field.path !== field.name.text) continue;
    members++;
    if (field.optional) {
      nonRequired ??= [];
      nonRequired.push(field.name.text);
    }
    if (field.type.text.includes('|')) nullable = true;
  }
  if (!nonRequired && !nullable) return;
  context.projections ??= {};
  context.projections[range.startLine + ':' + range.startCol] = {
    kind: 'shape',
    members,
    nonRequired,
  };
}

export function recordDocTypes(root: SyntaxNode, types: DocType[], context: DocTypes) {
  if (!types.length) return;
  documented.set(root.tree, types);
  const { out, typeRef } = context;
  for (const [i, type] of types.entries()) {
    const { head, qualifiedName, fields, range, owner, templates } = type;
    const alias = { ...head.anchor, range, name: '@declaration.type_alias' };
    out.push(
      { '@scope.class': { ...alias, name: '@scope.class' } },
      {
        '@declaration.type_alias': alias,
        ...(templates && {
          '@declaration.type-parameters': token(
            '@declaration.type-parameters',
            templates.list,
            range,
          ),
        }),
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
    for (const ref of templates?.references ?? []) typeRef(ref, range);
    if (!fields.length) recordAliasType(type, types[i + 1]?.range, context);
    else recordFieldShape(type, context);
    for (const field of fields)
      recordDocField(field, owner, qualifiedName, templates, range, context);
  }
}

function recordDocField(
  field: Tag,
  owner: SyntaxNode,
  qualifiedName: string,
  templates: DocType['templates'],
  range: Range,
  context: DocTypes,
) {
  const { out, typeRef } = context;
  const nested = field.path !== field.name.text;
  const record = field.record ?? (field.type.text.startsWith('{') ? field.type.range : undefined);
  const kind = nested ? '@type-binding.annotation' : '@type-binding.class-field';
  const spelling = field.record ? '{}' : stripOuterBalancedParens(field.type.text);
  out.push(
    {
      '@declaration.property': field.anchor,
      '@declaration.name': field.name,
      '@declaration.field-type': field.type,
      ...(nested && {
        '@declaration.qualified_name': token(
          '@declaration.qualified_name',
          qualifiedName + '.' + field.path,
          field.name.range,
        ),
      }),
    },
    {
      '@type-binding.name': { ...field.name, name: '@type-binding.name' },
      [kind]: token(kind, '1', field.name.range),
      '@type-binding.type': token(
        '@type-binding.type',
        field.optional ? spelling + ' | undefined' : spelling,
        field.type.range,
      ),
      ...(!record &&
        !field.additional &&
        !templates?.parameters.some((p) => p.name === field.ref.text) &&
        context.project?.(field.type, owner)),
    },
  );
  if (record) {
    const at = field.name.range;
    context.projections ??= {};
    context.projections['object:' + at.startLine + ':' + at.startCol] = {
      kind: 'object-methods',
      range: record,
    };
    out.push({ '@scope.object': token('@scope.object', field.type.text, record) });
  } else {
    typeRef(field.ref, range);
    if (field.additional) for (const ref of field.additional) typeRef(ref, range);
  }
}

/** Nested record fields belong to the property declaring the record.
 * Assign the same owner to lookup and graph nodes, including cache replay. */
export function populateDocOwners(parsed: ParsedFile) {
  const projections = declarationScope(parsed.captureSideChannel)?.projections;
  if (!projections) return;
  let owners: Map<string, string> | undefined;
  for (const field of parsed.localDefs) {
    const at = field.nameRange;
    if (field.type !== 'Property' || !at) continue;
    const fact = projections['object:' + at.startLine + ':' + at.startCol];
    if (fact?.kind !== 'object-methods') continue;
    const id = makeScopeId({ filePath: parsed.filePath, range: fact.range, kind: 'Object' });
    owners ??= new Map();
    owners.set(id, field.nodeId);
  }
  if (!owners) return;
  for (const scope of parsed.scopes) {
    const owner = owners.get(scope.id);
    if (!owner) continue;
    for (const field of scope.ownedDefs) {
      if (field.type === 'Property') (field as { ownerId?: string }).ownerId = owner;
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
      const qualified = qualifiedName + '.' + tag.path;
      const parent =
        tag.path === tag.name.text
          ? owner
          : 'Property:' + filePath + ':' + qualified.slice(0, -tag.name.text.length - 1);
      add(docMember(filePath, tag, qualified, tag.anchor.range, parent));
    }
  }
  return { nodes, symbols, relationships };
};
