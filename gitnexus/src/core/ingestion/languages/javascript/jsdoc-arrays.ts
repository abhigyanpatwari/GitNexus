import { makeScopeId, type Capture, type CaptureMatch, type NameClaim } from 'gitnexus-shared';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { hasEsmSyntax } from '../../ts-js-export-marker.js';
import { MAX_CHAIN_DEPTH } from '../../utils/call-analysis.js';
import { decodeStringLiteral } from '../../utils/ecmascript-literals.js';
import { typeApplicationArguments } from '../../utils/template-arguments.js';
import { tsAwaitedType } from '../typescript/awaited.js';
import { awaitContext } from '../typescript/contextual-keywords.js';
import {
  addImportClaim,
  buildImportMatch,
  importTypeNameMatcher,
  typeImportOptions,
} from '../typescript/import-decomposer.js';
import { getTsParser } from '../typescript/query.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { isNamedType, nonNullableArms, tsAppliedName } from '../typescript/interpret.js';
import { stripOuterBalancedParens } from './union-receiver.js';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import {
  canonicalTypeScriptName,
  JS_IDENT_PART as IDENTIFIER,
  SIMPLE_IDENT_RE,
} from '../typescript/identifiers.js';
import { docArgument, recordDocTypes, type DocType, type DocTypes } from './jsdoc-typedefs.js';

const ARRAY_APPLICATION = /^(ReadonlyArray|Array)<(.+)>$/u;

/** JSDoc arrays yield elements by subscript. Promises yield values by await. */
export function jsArrayElementType(type: string, via: ElementAccessRoute): string | undefined {
  if (via.kind === 'await') return tsAwaitedType(type);
  return via.kind === 'index' ? jsDocArrayElement(type) : undefined;
}

/** Read exactly one array dimension from the written JSDoc type. */
export function jsDocArrayElement(type: string): string | undefined {
  const spelling = type.replace(/\s+/gu, '');
  if (spelling.endsWith('[]')) return spelling.slice(0, -2) || undefined;
  return ARRAY_APPLICATION.exec(spelling)?.[2];
}

const VALUE_LITERALS = new Set([
  'number',
  'string',
  'true',
  'false',
  'null',
  'undefined',
  'array',
  'object',
  'template_string',
  'regex',
  'unary_expression',
]);

// Generic declarations and imports can own methods. A non-generic class
// blocks the array spelling, but Array<T> cannot denote that invalid type.
type ArrayClaim = 'owner' | 'opaque';

function documentedTemplate(doc: SyntaxNode | null | undefined) {
  const text = templateText(doc);
  return text !== undefined && !templateParameters(text).next().done;
}

function claimsArrayType(root: SyntaxNode, claim: NameClaim): ArrayClaim | undefined {
  if (claim.kind === 'import') return 'owner';
  if (claim.isParameter || (claim.kind === 'blocked' && claim.purpose === 'value')) return;
  const { startLine, startCol, endLine, endCol } = claim.range;
  const node = root.namedDescendantForPosition(
    { row: startLine - 1, column: startCol },
    { row: endLine - 1, column: endCol },
  );
  if (node.type === 'class_declaration')
    return documentedTemplate(documentationNode(node)) ? 'owner' : 'opaque';
  const declarator = node.namedChildren.find(
    (child) => child.childForFieldName('name')?.text === claim.name,
  );
  const value = declarator?.childForFieldName('value');
  if (value?.type === 'class') {
    if ([node.previousNamedSibling, value.previousNamedSibling].some(documentedTemplate))
      return 'opaque';
    return;
  }
  if (!VALUE_LITERALS.has(value?.type ?? '')) return 'opaque';
}

function* lexicalArrayNames(text: string, root: SyntaxNode) {
  if (!text.includes('Array') && !text.includes('\\')) return;
  for (const claim of JSON.parse(text) as NameClaim[]) {
    const name = canonicalTypeScriptName(claim.name);
    if (name !== 'Array' && name !== 'ReadonlyArray') continue;
    const kind = claimsArrayType(root, claim);
    if (kind) yield { name, kind };
  }
}

// A tag may touch the opening comment or a line's leading star.
// Punctuation and letters adjacent to an @ are part of the prose.
const TAG_START = String.raw`(?:^/\*\*|^[ \t]*\*|^|\s)@`;
const JSDOC_ALIAS = new RegExp(String.raw`${TAG_START}(typedef|callback)\s+`, 'gmu');
const ALIAS_NAME = new RegExp(String.raw`\s*(${IDENTIFIER})(?=\s|\*/|$)`, 'uy');

// Quoted export keys can themselves contain `@` or `from './decoy.js'`.
function importDelimiter(text: string) {
  let end = 0;
  for (const token of text.matchAll(/\sfrom\s+['"]|['"@]/gu)) {
    if (token.index < end) continue;
    if (token[0] === '@') return;
    if (token[0].length > 1) return token;
    end = skipQuotedLiteral(text, token.index) ?? text.length;
  }
}

function* importTags(text: string, readTarget = false) {
  let consumed = 0;
  for (const { kind, at } of docImportTags(text)) {
    if (kind !== 'import' || at < consumed) continue;
    const start = at + '@import '.length;
    const rest = text.slice(start);
    const from = importDelimiter(rest);
    if (!from) continue;
    const pathStart = start + from.index + from[0].length - 1;
    const path = text.slice(pathStart);
    const end = skipQuotedLiteral(path, 0);
    const target = readTarget ? importTarget(path, end) : undefined;
    consumed = pathStart + (target?.end ?? end ?? 0);
    if (text[consumed] === ';') consumed++;
    yield {
      bindings: rest.slice(0, from.index).trim(),
      target,
      at,
      through: consumed,
    };
  }
}

export function* jsDocImportBindings(text: string): Iterable<string> {
  for (const { bindings } of importTags(text)) yield bindings;
}

// Stop at an unrecognized item. A comma in a quoted module key is not a separator.
const NAMED_IMPORT = /(?:([^\s,]+)\s+as\s+)?([^\s,]+)\s*(?:,\s*|$)/uy;
const QUOTED_ALIAS = /\s*as\s+([^\s,]+)\s*(?:,\s*|$)/uy;
const NAMESPACE_IMPORT = new RegExp(String.raw`^\*\s*as\s+(${IDENTIFIER})$`, 'u');

function namedImport(list: string, start: number) {
  const end = skipQuotedLiteral(list, start);
  if (end === null || list[start] === '`') return;
  const quoted = end > start;
  const pattern = quoted ? QUOTED_ALIAS : NAMED_IMPORT;
  pattern.lastIndex = end;
  const item = pattern.exec(list);
  if (!item) return;
  const local = canonicalTypeScriptName(item[quoted ? 1 : 2]);
  if (!SIMPLE_IDENT_RE.test(local)) return;
  const imported = quoted ? list.slice(start, end) : item[1] && canonicalTypeScriptName(item[1]);
  if (imported && !quoted && !SIMPLE_IDENT_RE.test(imported)) return;
  return { imported, local, next: pattern.lastIndex };
}

function* importSpecifiers(bindings: string) {
  const comma = bindings.indexOf(',');
  const first = (comma < 0 ? bindings : bindings.slice(0, comma)).trimEnd();
  if (SIMPLE_IDENT_RE.test(first)) {
    yield { kind: 'default' as const, name: 'default', alias: first };
    if (comma < 0) return;
    bindings = bindings.slice(comma + 1).trimStart();
  }
  if (!bindings.startsWith('{') || !bindings.endsWith('}')) {
    const alias = NAMESPACE_IMPORT.exec(bindings)?.[1];
    if (alias) yield { kind: 'namespace' as const, name: '*', alias };
    return;
  }
  const list = bindings.slice(1, -1).trim();
  let index = 0;
  while (index < list.length) {
    const item = namedImport(list, index);
    if (!item) return;
    const { imported, local, next } = item;
    index = next;
    if (imported) yield { kind: 'named-alias' as const, name: imported, alias: local };
    else yield { kind: 'named' as const, name: local };
  }
}

function importTarget(path: string, end: number | null) {
  if (!end) return;
  const source = decodeStringLiteral(path.slice(0, end));
  if (!source) return;
  const rest = path.slice(end).trimStart();
  if (!/^with\b/u.test(rest)) return { source, end };
  const attributes =
    /^with\s*\{\s*(['"])resolution-mode\1\s*:\s*(['"])(require|import)\2\s*(?:,\s*)?\}/u.exec(rest);
  if (attributes)
    return { source, loader: attributes[3], end: path.length - rest.length + attributes[0].length };
}

export const INLINE_PARAM_IMPORT = /^import\s*\(\s*/u;

// An attributed import uses the same loader rules as an inline TS type.
function attributedImport(value: string) {
  const group = docTypeGroup(value, value.indexOf('('), '(', ')');
  if (!group) return;
  const call = value.slice(0, group.end);
  const tree = parseSourceSafe(getTsParser(), call);
  const expr = tree.rootNode.firstNamedChild?.firstNamedChild;
  if (expr?.type !== 'call_expression' || expr.hasError || expr.endIndex !== call.length) return;
  const option = typeImportOptions(expr);
  if (option === null) return;
  if (!option) return { call };
  const loader = option.text;
  if (loader === 'require' || loader === 'import') return { call, loader } as const;
}

type DocTypeImport = { source: string; call: string; loader?: 'import' | 'require' };

function jsDocImportCall(value: string): DocTypeImport | undefined {
  const start = INLINE_PARAM_IMPORT.exec(value)?.[0].length;
  if (!start || (value[start] !== '"' && value[start] !== "'")) return;
  const after = skipQuotedLiteral(value, start);
  if (!after) return;
  const source = decodeStringLiteral(value.slice(start, after));
  if (!source) return;
  const tail = value.slice(after);
  const close = /^\s*\)/u.exec(tail);
  if (close) return { source, call: value.slice(0, after + close[0].length) };
  if (!/^\s*,/u.test(tail)) return;
  const attributed = attributedImport(value);
  if (attributed) return { source, ...attributed };
}

/** Read an import type without binding the qualified member or loading a value. */
export function jsDocInlineImport(value: string) {
  const imported = jsDocImportCall(value);
  if (!imported) return;
  const rest = value.slice(imported.call.length).trimStart();
  if (!rest.startsWith('.')) return;
  const member = rest.slice(1);
  const names = member.split('.').map((part) => canonicalTypeScriptName(part.trim()));
  if (!names.every((part) => SIMPLE_IDENT_RE.test(part))) return;
  const leaf = member.slice(member.lastIndexOf('.') + 1).trimStart();
  return { value, ...imported, path: names.join('.'), leaf };
}

// TypeScript resets inline code at CR or LF. A run of at least three ticks
// toggles a fence regardless of opener length. Replace only @ to preserve offsets.
export function jsDocTagText(text: string): string {
  if (!text.includes('`') || !text.includes('@')) return text;
  let inline = false;
  let fenced = false;
  return text.replace(/`+|@|[\r\n]/gu, (token) => {
    if (token === '@') return inline || fenced ? ' ' : token;
    if (!token.startsWith('`')) inline = false;
    else {
      if (token.length >= 3) fenced = !fenced;
      // A run inside the fence marks this line as code. The closing run
      // toggles inline state once per tick, like a run outside the fence.
      if (fenced) inline = true;
      else if (token.length % 2 !== 0) inline = !inline;
    }
    return token;
  });
}

type DocImport = { kind: 'import'; match: CaptureMatch; importTag?: true };
type DocName = { name: string; target?: DocImport | DocType };

const DOC_TAG = new RegExp(String.raw`${TAG_START}([a-z]+)(?=[\s{])`, 'gmu');
const TYPE_TAG =
  /^(?:type(?:def)?|returns?|param|arg(?:ument)?|this|satisfies|template|throws|exception)$/u;
const BARE_TYPE_TAG = /^(?:type|this|satisfies)$/u;

const DOC_TYPE_PREFIX = 'type T=';
function importContext(written: string, braced: boolean) {
  // Preserve the width of the JSDoc generic dot, rest prefix, optional
  // suffix and escapes. These cannot affect the position of a module.
  if (braced) written = written.replace(/^\.\.\./u, '   ').replace(/=$/u, ' ');
  written = written.replace(/\.(?=<)/gu, ' ').replace(/\\./gu, '__');
  const tree = parseSourceSafe(getTsParser(), DOC_TYPE_PREFIX + written);
  return importTypeNameMatcher(tree.rootNode, DOC_TYPE_PREFIX.length, !braced);
}

// A JSDoc import can occur inside another type. Check the context with the
// provider's type grammar, using a same-width name for each verified import.
// This also keeps examples in string and template literal text out of the graph.
function* nestedImports(value: string, offset: number, braced: boolean) {
  if (!value.includes('import')) return;
  const candidates = [];
  let written = '',
    from = 0;
  for (const match of value.matchAll(/\bimport\s*\(/gu)) {
    if (match.index < from) continue;
    const imported = jsDocImportCall(value.slice(match.index));
    if (!imported) continue;
    const start = match.index;
    // An outermost import was already proven by its own syntax.
    if (
      (start === 0 || /^typeof\s+$/u.test(value.slice(0, start))) &&
      !value.includes('import', start + imported.call.length)
    ) {
      yield { start: offset + start, imported };
      return;
    }
    written += value.slice(from, start) + '_'.repeat(imported.call.length);
    candidates.push({ start, imported });
    from = start + imported.call.length;
  }
  if (!candidates.length) return;
  const matches = importContext(written + value.slice(from), braced);
  if (!matches) return;
  for (const { start, imported } of candidates) {
    if (matches(start, imported.call.length)) yield { start: offset + start, imported };
  }
}

const PARAM_NAME = new RegExp(String.raw`${IDENTIFIER}(?:\.${IDENTIFIER})*`, 'uy');

function skipDocWhitespace(text: string, start: number) {
  while (start < text.length && /\s/u.test(text[start])) start++;
  return start;
}

function docTagNameEnd(tags: string, start: number) {
  const name = docTypeGroup(tags, start, '[', ']');
  if (name && /^[$_\p{ID_Start}]/u.test(name.content)) return name.end;
}

// Heritage tags consume a qualified name with optional type arguments.
// Bare types can also begin with a tuple or a parameter list.
function docTagContents(tags: string, start: number, heritage: boolean) {
  if (heritage && tags[start] === '{') {
    start = skipDocWhitespace(tags, start + 1);
    const quoted = skipQuotedLiteral(tags, start);
    if (quoted && quoted > start) return quoted;
  }
  if (!heritage && tags[start] === '[') return docTypeGroup(tags, start, '[', ']')?.end;
  if (!heritage && tags[start] === '(') return docTypeGroup(tags, start, '(', ')')?.end;
  PARAM_NAME.lastIndex = start;
  if (PARAM_NAME.test(tags)) return docTypeGroup(tags, PARAM_NAME.lastIndex, '<', '>')?.end;
}

// Parameters can put the name before the type. A bracketed name can itself
// contain a quoted default, on either side of the type.
function docTagType(tags: string, start: number, kind: string) {
  const param = /^(?:param|arg(?:ument)?|prop(?:erty)?)$/u.test(kind);
  const optional = param || kind === 'template';
  const first = optional ? docTagNameEnd(tags, start) : undefined;
  if (param) {
    PARAM_NAME.lastIndex = start;
    start = first ?? start + (PARAM_NAME.exec(tags)?.[0].length ?? 0);
  }
  const { group, end } = docTagBoundary(tags, start, '{', '}');
  const last = optional && group && !first ? docTagNameEnd(tags, end) : undefined;
  const bare = BARE_TYPE_TAG.test(kind) && !group ? docTagContents(tags, start, false) : undefined;
  return { group, start, through: last ?? bare ?? Math.max(end, first ?? 0) };
}

// Both import forms must skip quoted tags inside a braced type. Braces in
// prose (for example after @example) do not hide a following import tag.
// Only an object typedef owns a following sequence of property declarations.
function* docImportTags(tags: string) {
  let through = 0;
  let object = false;
  for (const tag of tags.matchAll(DOC_TAG)) {
    const at = tag.index + tag[0].indexOf('@');
    if (at < through) continue;
    const kind = tag[1];
    const after = tag.index + tag[0].length;
    const property = kind === 'prop' || kind === 'property';
    const typed = property ? object : TYPE_TAG.test(kind);
    const imported = kind === 'import' && tags[after] !== '{';
    const start = skipDocWhitespace(tags, after);
    const type = typed || imported ? docTagType(tags, start, kind) : undefined;
    const group = type?.group;
    if (!property)
      object = kind === 'typedef' && (!group || /^[Oo]bject(?:\[\])?$/u.test(group.content));
    if (type) {
      through = type.through;
      yield { kind, at, start: type.start, group: type.group };
    } else if (kind === 'callback') {
      // The parameter and return tags carry the callback's types.
      yield { kind, at, start, group: undefined };
    } else if (/^(?:augments|extends|implements)$/u.test(kind)) {
      through = docTagContents(tags, start, true) ?? start;
    }
  }
}

function* importTypeStarts(tags: string) {
  for (const { kind, start, group } of docImportTags(tags)) {
    if (kind === 'import') continue;
    if (group) yield* nestedImports(group.content, tags.indexOf(group.content, start + 1), true);
    else if (BARE_TYPE_TAG.test(kind)) {
      const tail = tags
        .slice(start)
        .split(/\s@|\*\//u, 1)[0]
        .trimEnd();
      yield* nestedImports(tail, start, false);
    }
  }
}

const INLINE_DOC_TARGETS = new Set([
  'parenthesized_expression',
  'function_expression',
  'generator_function',
  'arrow_function',
  'variable_declarator',
]);
const DOC_CONTAINERS = new Set([
  'program',
  'statement_block',
  'class_body',
  'object',
  'switch_case',
  'switch_default',
]);

// The JS grammar can end a statement on an identifier spelled await or
// export. An operator or export keyword still owns the following expression.
function continuedStatement(previous: SyntaxNode, context: DocImportContext) {
  if (previous.startIndex === previous.endIndex) return true;
  const last = previous.descendantForIndex(previous.endIndex - 1);
  if (last.type !== 'identifier') return false;
  if (last.text === 'export') return true;
  if (last.text !== 'await') return false;
  const role = awaitContext(last);
  if (role === 'script') {
    context.moduleSyntax ??= hasEsmSyntax(last.tree.rootNode);
    return context.moduleSyntax;
  }
  return role === 'operator';
}

// Trailing comments belong to the preceding statement, even in a sequence.
function leadingDocumentation(doc: SyntaxNode, context: DocImportContext) {
  for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth++) {
    const previous = doc.previousSibling;
    if (!previous) return true;
    if (previous.endPosition.row !== doc.startPosition.row)
      return !continuedStatement(previous, context);
    if (previous.type !== 'comment') return false;
    doc = previous;
  }
  return false;
}

function standaloneTypeDeclaration(tags: string) {
  // Use the same tag boundaries as the import scanner. A quoted tag in
  // an unattached type does not turn the comment into a declaration.
  for (const { kind } of docImportTags(joinJsDocLines(tags, true))) {
    if (kind === 'typedef' || kind === 'callback') return true;
  }
  return false;
}

function attachedTypeImport(doc: SyntaxNode, tags: string, context: DocImportContext) {
  const owner = doc.parent?.type;
  if (owner === 'await_expression' && awaitContext(doc) === 'script') return false;
  let next = doc.nextNamedSibling;
  for (let depth = 0; next?.type === 'comment' && depth < MAX_CHAIN_DEPTH; depth++)
    next = next.nextNamedSibling;
  if (!next)
    return (
      owner === 'program' && leadingDocumentation(doc, context) && standaloneTypeDeclaration(tags)
    );
  if (next.type === 'comment') return false;
  if (owner === 'formal_parameters' || INLINE_DOC_TARGETS.has(next.type)) return true;
  if (next.type === 'expression_statement')
    return (
      next.firstNamedChild?.type === 'parenthesized_expression' ||
      leadingDocumentation(doc, context)
    );
  return (
    (next.type === 'class' || DOC_CONTAINERS.has(owner ?? '')) && leadingDocumentation(doc, context)
  );
}

function recordTypeImports(doc: SyntaxNode, tags: string, context: DocImportContext) {
  // Repeated annotations share only offsets relative to the comment. Check
  // attachment and compute source positions separately for every occurrence.
  if (context.lastTypeImports?.tags !== tags)
    context.lastTypeImports = { tags, visits: [...importTypeStarts(joinJsDocLines(tags, true))] };
  const { visits } = context.lastTypeImports;
  if (!visits.length || !attachedTypeImport(doc, tags, context)) return;
  const record = context.programImport(doc);
  for (const { start, imported } of visits) record(imported.source, start, imported.loader);
}

function jsDocArrayNames(doc: SyntaxNode, imports?: DocImportContext) {
  const names: DocName[] = [];
  const raw = jsDocTagText(doc.text);
  const imported = raw.includes('@import')
    ? importNamesInTags(raw, names, imports && doc)
    : undefined;
  const tags = imported?.tags ?? raw;
  if (imports && tags.includes('import')) recordTypeImports(doc, tags, imports);
  let locals: (DocName & { at: number })[] | undefined;
  for (const tag of tags.matchAll(JSDOC_ALIAS)) {
    const start = tag.index + tag[0].length;
    const type =
      tag[1] === 'typedef' && tags[start] === '{' ? extractBalancedBraces(tags, start) : undefined;
    if (type === null) continue;
    ALIAS_NAME.lastIndex = type?.end ?? start;
    const name = ALIAS_NAME.exec(tags)?.[1];
    if (!name) continue;
    const local = { name, at: tag.index + tag[0].indexOf('@') };
    locals ??= [];
    locals.push(local);
    names.push(local);
  }
  return { names, locals, tags, boundaries: imported?.boundaries };
}

function importNamesInTags(tags: string, names: DocName[], doc?: SyntaxNode) {
  // TS1473 limits an import tag to the top level. A typedef may be local.
  const topLevel = doc?.parent?.type === 'program';
  const paired =
    tags.includes('@typedef') || tags.includes('@callback') || /\bimport\s*\(/u.test(tags);
  const text = joinJsDocLines(tags, paired);
  let cursor = 0;
  let alias = '';
  let boundaries: number[] | undefined;
  for (const { bindings, target, at, through } of importTags(text, topLevel)) {
    // An export key can itself contain @typedef. Exclude the import from
    // the local declaration without moving its source positions.
    if (paired && target) {
      // A tag ends the previous declaration even if its import list is empty.
      boundaries ??= [];
      boundaries.push(at);
      alias += text.slice(cursor, at) + ' '.repeat(through - at);
      cursor = through;
    }
    for (const spec of importSpecifiers(bindings)) {
      const name = spec.alias ?? spec.name;
      if (!doc || !target) {
        names.push({ name });
        continue;
      }
      const base = buildImportMatch(doc, {
        ...spec,
        source: target.source,
        atNode: doc,
        typeOnly: true,
      });
      const match = target.loader
        ? { ...base, '@import.loader': syntheticCapture('@import.loader', doc, target.loader) }
        : base;
      names.push({ name, target: { kind: 'import', match, importTag: true } });
    }
  }
  return { tags: paired ? alias + text.slice(cursor) : '', boundaries };
}

export function* jsDocImportNames(text: string): Iterable<string> {
  if (!text.startsWith('/**')) return;
  for (const bindings of jsDocImportBindings(joinJsDocLines(jsDocTagText(text)))) {
    for (const spec of importSpecifiers(bindings)) yield spec.alias ?? spec.name;
  }
}

/** Reuse the lexical ownership captured for ECMAScript declarations and imports. */
function arrayContainerShadows(matches: readonly CaptureMatch[], root: SyntaxNode) {
  const scopes = new Map<string, ArrayClaim>();
  for (const match of matches) {
    const capture = match['@scope.name-claims'];
    if (!capture) continue;
    for (const { name, kind } of lexicalArrayNames(capture.text, root)) {
      scopes.set(`${name}:${sourceRangeKey(capture.range)}`, kind);
    }
  }
  return scopes;
}

// Only a direct application that forwards its own parameter is a type import.
// A transformation, another argument, or another tag needs separate evidence.
const FORWARDED_TYPE = new RegExp(
  String.raw`^/\*\*\s*@template\s+(?<param>${IDENTIFIER})\s+@typedef\s+\{\s*` +
    String.raw`import\s*\(\s*(?<quote>['"])(?<source>[^"'\\\r\n]+)\k<quote>\s*\)\s*\.\s*` +
    String.raw`(?<name>${IDENTIFIER})\s*<\s*\k<param>\s*>\s*\}\s+(?<alias>${IDENTIFIER})\s*$`,
  'u',
);

function forwardedType(doc: SyntaxNode, alias: string) {
  const text = doc.text;
  if (!text.includes('import') || !text.endsWith('*/')) return;
  // Strip the delimiter before joining continuation lines. The final
  // star of a multiline comment is not part of the last tag.
  const target = FORWARDED_TYPE.exec(joinJsDocLines(text.slice(0, -2)))?.groups;
  if (target?.alias !== alias) return;
  return {
    ...buildImportMatch(doc, {
      kind: 'named-alias',
      alias,
      name: target.name,
      source: target.source,
      typeOnly: true,
      atNode: doc,
    }),
    '@import.forwarded-type': syntheticCapture('@import.forwarded-type', doc, ''),
  };
}

interface DocImportContext extends DocTypes {
  moduleSyntax?: boolean;
  lastTypeImports?: {
    tags: string;
    visits: readonly { start: number; imported: DocTypeImport }[];
  };
  programImport: (
    doc: SyntaxNode,
  ) => (specifier: string, start: number, loader?: 'import' | 'require') => void;
  localType: (
    doc: SyntaxNode,
    owner: SyntaxNode,
    tags: string,
    first: number,
  ) => (name: string, start: number, end: number) => DocType | undefined;
  owner: (block: SyntaxNode) => SyntaxNode | undefined;
}

type DocAliases = Map<string, DocType | DocImport | undefined>;

function docTypeLookup(scopes: Map<string, DocAliases>, declared: Map<string, Set<string>>) {
  return function lookup(origin: SyntaxNode, name: string) {
    const names = new Set([name]);
    for (let node: SyntaxNode | null = origin; node; node = node.parent) {
      if (hasTemplateParameter(node, names)) return;
      const key = sourceRangeKey(syntheticCapture('', node, '').range);
      if (declared.get(key)?.has(name)) return true;
      const aliases = scopes.get(key);
      if (!aliases?.has(name)) continue;
      const target = aliases.get(name);
      // A blocked name cannot fall through to a class in the caller.
      return target?.kind === 'import' ? true : (target ?? false);
    }
  };
}

function aliasTarget(
  alias: DocType,
  spelling: string,
  origin: SyntaxNode,
  lookup: ReturnType<typeof docTypeLookup>,
) {
  if (alias.callback) return;
  const { head, templates, owner } = alias;
  const argument = templates && docArgument(templates.parameters, spelling, head.type.text);
  if (argument === null) return;
  const name = argument?.name ?? head.ref.text;
  const supplied = argument && !argument.defaulted;
  const next = lookup(supplied ? origin : owner, name);
  if (!next) return;
  return { supplied, next, type: argument?.text ?? head.type.text } as const;
}

function projectRecord(
  capture: Capture,
  origin: SyntaxNode,
  lookup: ReturnType<typeof docTypeLookup>,
  path?: ReturnType<typeof templateArrayPath>,
) {
  const type = capture.text;
  if (type.indexOf('<') === type.lastIndexOf('<')) return;
  // Only arguments forwarded by the caller stay in its scope. A default
  // or a closed alias belongs to its declaration.
  const text = boundApplication(type, path ?? templateArrayPath(type), (spelling) => {
    for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth++) {
      const name = tsAppliedName(spelling);
      const alias = name && lookup(origin, name);
      if (!alias || alias === true || alias.fields.length) break;
      const target = aliasTarget(alias, spelling, origin, lookup);
      if (!target?.supplied) break;
      spelling = target.type;
    }
    return spelling;
  });
  if (text !== capture.text)
    return { '@type-binding.type': { ...capture, name: '@type-binding.type', text } };
}

// Keep the annotation, but never promote an opaque element to the array owner.
function untypedDocBinding(capture: Capture, array: boolean): CaptureMatch {
  return {
    '@type-binding.type': capture,
    '@type-binding.untyped': { ...capture, name: '@type-binding.untyped', text: '1' },
    ...(array && {
      '@jsdoc.shadowed-array': { ...capture, name: '@jsdoc.shadowed-array', text: '1' },
    }),
  };
}

// A callback or template still carries a contract. A plain alias of
// an unresolved type supplies no evidence for a subscript operation.
function unresolvedArrayElement(capture: Capture, alias: DocType, suffix: string) {
  if (suffix && !alias.callback && !alias.templates) return untypedDocBinding(capture, true);
}

function docProjection(filePath: string, lookup: ReturnType<typeof docTypeLookup>) {
  return (capture: Capture, origin: SyntaxNode) => {
    if (/[|?!()]/u.test(capture.text)) return;
    const path = templateArrayPath(capture.text);
    // The outer generic container was checked by jsDocArrayTypeCaptures.
    // Further dimensions must be explicit [] before we can flatten them.
    if (!path || path.dimensions.some((container, i) => i > 0 && container)) return;
    let suffix = '[]'.repeat(path.dimensions.length);
    let spelling = path.parameter;
    let alias = lookup(origin, tsAppliedName(spelling) ?? spelling);
    if (alias === false) return untypedDocBinding(capture, !!suffix);
    if (!alias || alias === true) return;
    if (alias.fields.length) return projectRecord(capture, origin, lookup, path);
    for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth++) {
      const target = aliasTarget(alias, spelling, origin, lookup);
      if (!target) return unresolvedArrayElement(capture, alias, suffix);
      const { type, next, supplied } = target;
      if (next === true || next.fields.length) {
        const projected = {
          '@type-binding.type': { ...capture, name: '@type-binding.type', text: type + suffix },
        };
        if (supplied)
          return projectRecord(projected['@type-binding.type'], origin, lookup) ?? projected;
        const scope = makeScopeId({ filePath, range: alias.range, kind: 'Class' });
        return {
          ...projected,
          '@type.lookup-scope': { ...capture, name: '@type.lookup-scope', text: scope },
        };
      }
      const inner = templateArrayPath(type);
      if (!inner || inner.dimensions.some(Boolean)) return;
      spelling = inner.parameter;
      suffix += '[]'.repeat(inner.dimensions.length);
      alias = next;
    }
  };
}

function addDocImports(
  aliases: DocAliases,
  claims: NameClaim[],
  out: CaptureMatch[],
  types: DocType[],
) {
  let blocked = false;
  for (const [name, match] of aliases) {
    if (!match) {
      blocked = true;
      continue;
    }
    const range = match.kind === 'import' ? match.match['@import.statement'].range : match.range;
    // Even an opaque typedef owns its name. Only projection needs evidence
    // of a target, checked by aliasTarget in the declaration's scope.
    const claim: NameClaim = { name, range, kind: match.kind, purpose: 'type', hoisted: true };
    // Only @import reserves the value name. A typedef may coexist with a value.
    if (match.kind === 'import' && match.importTag) addImportClaim(claims, claim);
    else claims.push(claim);
    if (match.kind === 'binding') types.push(match);
    else out.push(match.match);
  }
  return blocked;
}

// A class or import ends the outward search for its type. Value-only
// locals cannot hide a typedef from the enclosing scope.
function claimedTypes(claims: readonly NameClaim[], aliases?: DocAliases, names?: Set<string>) {
  for (const claim of claims) {
    if (claim.purpose === 'value' || claim.isParameter) continue;
    const name = canonicalTypeScriptName(claim.name);
    names ??= new Set();
    names.add(name);
    // A second type makes the imported owner ambiguous.
    if (aliases?.has(name)) aliases.set(name, undefined);
  }
  return names;
}

function registerDocImports(
  scopes: Map<string, DocAliases>,
  context: DocImportContext,
  root: SyntaxNode,
) {
  const { out } = context;
  const types: DocType[] = [];
  const declared = new Map<string, Set<string>>();
  const pending = [];
  for (const [index, capture] of out.entries()) {
    const entry = capture['@scope.name-claims'];
    if (!entry) continue;
    const key = sourceRangeKey(entry.range);
    const aliases = scopes.get(key);
    if (!aliases && entry.text === '[]') continue;
    const claims = JSON.parse(entry.text) as NameClaim[];
    const names = claimedTypes(claims, aliases, declared.get(key));
    if (names) declared.set(key, names);
    if (!aliases) continue;
    pending.push({ index, capture, entry, aliases, claims });
  }
  let blocked = false;
  for (const { index, capture, entry, aliases, claims } of pending) {
    if (addDocImports(aliases, claims, out, types)) blocked = true;
    out[index] = {
      ...capture,
      '@scope.name-claims': { ...entry, text: JSON.stringify(claims) },
    };
  }
  if (types.length || blocked)
    context.project = docProjection(context.filePath, docTypeLookup(scopes, declared));
  if (types.length) recordDocTypes(root, types, context);
  return declared;
}

function docAlias(
  doc: SyntaxNode,
  { locals, boundaries, tags }: ReturnType<typeof jsDocArrayNames>,
  owner: SyntaxNode,
  context: DocImportContext,
) {
  if (!locals) return;
  const first = locals[0];
  const match = locals.length === 1 && forwardedType(doc, first.name);
  if (match) {
    first.target = { kind: 'import', match };
    return;
  }
  // A shared template can apply even to aliases preceding its tag.
  if (tags.includes('@template', first.at)) return;
  const read = context.localType(doc, owner, tags, first.at);
  // An intervening import ends a callback's signature or property list.
  // Imports and local declarations are both in source order.
  let imported = 0;
  for (const [i, entry] of locals.entries()) {
    while (boundaries && boundaries[imported] < entry.at) imported++;
    const end = boundaries?.[imported] ?? tags.length - 2;
    entry.target = read(entry.name, entry.at, Math.min(locals[i + 1]?.at ?? end, end));
  }
}

function jsDocAliasShadows(nodes: readonly SyntaxNode[], imports?: DocImportContext) {
  const scopes = new Map<string, DocAliases>();
  for (const doc of nodes) {
    if (doc.type !== 'comment' || !doc.text.startsWith('/**') || !doc.parent) continue;
    const group = jsDocArrayNames(doc, imports);
    if (!group.names.length) continue;
    const owner = imports?.owner(doc.parent);
    const key = sourceRangeKey(syntheticCapture('', owner ?? doc.parent, '').range);
    const aliases: DocAliases = scopes.get(key) ?? new Map();
    if (owner && imports) docAlias(doc, group, owner, imports);
    for (const { name, target } of group.names)
      aliases.set(name, aliases.has(name) ? undefined : target);
    scopes.set(key, aliases);
  }
  const declared =
    scopes.size && imports ? registerDocImports(scopes, imports, nodes[0]) : undefined;
  return { scopes, declared };
}

function aliasShadows(
  names: Set<string>,
  container: string | undefined,
  aliases?: DocAliases,
  declared?: Set<string>,
) {
  for (const name of names) {
    if (aliases?.has(name)) {
      // A forwarded type also shadows a built-in container of that name.
      if (container === name || !aliases.get(name)) return true;
      names.delete(name);
    } else if (declared?.has(name)) names.delete(name);
  }
  return false;
}

function hasValidBraceCloseFollow(text: string, closeIdx: number): boolean {
  let after = closeIdx + 1;
  while (after < text.length && (text[after] === ' ' || text[after] === '\t')) after++;
  return text[after] !== '}' && text[after] !== '{';
}

/** Return the offset after a quoted literal, the starting offset for other
 * tokens and null for an unterminated string. */
export function skipQuotedLiteral(text: string, start: number): number | null {
  const quote = text[start];
  if (quote !== '"' && quote !== "'" && quote !== '`') return start;
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === quote) return i + 1;
    i += text[i] === '\\' ? 2 : 1;
  }
  return null;
}

/**
 * Read a leading `{...}` type after a tag. Reject unbalanced
 * delimiters or malformed extra closing braces (`{{ a: A }}} opts`) cleanly.
 */
export function extractBalancedBraces(
  text: string,
  start: number,
): { content: string; end: number } | null {
  const group = docTypeGroup(text, start, '{', '}');
  return group && hasValidBraceCloseFollow(text, group.end - 1) ? group : null;
}

function docTypeGroup(text: string, start: number, open: string, close: string) {
  return docTagBoundary(text, start, open, close).group;
}

// A missing closer invalidates the type. Still skip the quoted text already
// read and resume at the next unquoted tag.
function docTagBoundary(text: string, start: number, open: string, close: string) {
  const openIdx = skipDocWhitespace(text, start);
  if (text[openIdx] !== open) return { group: null, end: openIdx };
  let depth = 1;
  let i = openIdx + 1;
  while (i < text.length) {
    const ch = text[i];
    // Outside literals a new tag ends a broken type and only Unicode
    // escapes are legal. An escaped quote must not open another string.
    if (ch === '\\' && text[i + 1] !== 'u') break;
    const after = skipQuotedLiteral(text, i);
    if (after === null || ch === '@') break;
    if (ch === open) depth++;
    else if (ch === close) depth--;
    if (depth === 0) break;
    i = Math.max(i + 1, after);
  }
  if (depth) return { group: null, end: i };
  const end = i + 1;
  return { group: { content: text.slice(openIdx + 1, i).trim(), end }, end };
}

const TYPE_NAMES = new RegExp(IDENTIFIER, 'gu');
const TEMPLATE_TAG = new RegExp(String.raw`${TAG_START}template\s+`, 'gmu');
const TEMPLATE_PARAMETERS = new RegExp(
  String.raw`\s*(${IDENTIFIER}(?:\s*,\s*${IDENTIFIER})*)`,
  'uy',
);
const TEMPLATE_SEPARATOR = /\s*,\s*/uy;

function templateGroup(text: string, start: number) {
  TEMPLATE_PARAMETERS.lastIndex = start;
  const plain = TEMPLATE_PARAMETERS.exec(text);
  if (plain) return { names: splitCommaList(plain[1]), end: TEMPLATE_PARAMETERS.lastIndex };
  const group = docTypeGroup(text, start, '[', ']');
  if (!group) return;
  const equal = group.content.indexOf('=');
  const name = group.content.slice(0, equal).trim();
  const defaultType = group.content.slice(equal + 1).trim();
  if (equal <= 0 || !SIMPLE_IDENT_RE.test(name) || !defaultType) return;
  const defaultStart = text.indexOf(defaultType, text.indexOf('=', start) + 1);
  return { names: [name], defaultType, defaultStart, end: group.end };
}

// Only the leading brace group constrains the first parameter. A description
// may contain examples, inline links and more brace groups.
function* templateTag(text: string, start: number) {
  const constraint = text[start] === '{' ? extractBalancedBraces(text, start) : undefined;
  if (constraint === null) return;
  let cursor = constraint?.end ?? start;
  while (cursor < text.length) {
    const group = templateGroup(text, cursor);
    if (!group) return;
    const bound = cursor === constraint?.end ? constraint.content : undefined;
    yield { ...group, bound, boundStart: bound ? text.indexOf(bound, start + 1) : undefined };
    TEMPLATE_SEPARATOR.lastIndex = group.end;
    if (!TEMPLATE_SEPARATOR.test(text)) return;
    cursor = TEMPLATE_SEPARATOR.lastIndex;
  }
}

export function* templateParameters(text: string) {
  // A typedef or callback declares its own parameters independently of a following class.
  if (!text.matchAll(JSDOC_ALIAS).next().done) return;
  for (const tag of text.matchAll(TEMPLATE_TAG))
    yield* templateTag(text, tag.index + tag[0].length);
}

/**
 * Join the continuation lines of a JSDoc block: from a line break, through the
 * indentation, to the leading `*` and one following space becomes one space.
 * Whitespace before the line break stays, as does whitespace without a `*`.
 * Retain the full width when locating references in the original comment.
 */
export function joinJsDocLines(text: string, preserveOffsets = false): string {
  return text.replace(/(\s+)(\*\s?)?/gu, (match: string, space: string, star?: string) => {
    const lineBreak = space.indexOf('\n');
    if (star === undefined || lineBreak < 0) return match;
    return preserveOffsets ? ' '.repeat(match.length) : `${space.slice(0, lineBreak)} `;
  });
}

/** Split a comma-separated list, dropping only the whitespace around each comma. */
export function splitCommaList(list: string): string[] {
  const parts = list.split(',');
  return parts.map((part, index) => {
    const start = index === 0 ? part : part.trimStart();
    return index === parts.length - 1 ? start : start.trimEnd();
  });
}

/** Template parameters and their uses share the same attached documentation. */
export function documentationNode(node: SyntaxNode): SyntaxNode | undefined {
  for (
    let sibling = node.previousNamedSibling;
    sibling?.type === 'comment';
    sibling = sibling.previousNamedSibling
  ) {
    if (sibling.text.startsWith('/**')) return sibling;
  }
  // An exported declaration can also be documented before the export keyword.
  return node.parent?.type === 'export_statement' ? documentationNode(node.parent) : undefined;
}

function templateText(doc: SyntaxNode | null | undefined) {
  if (doc?.type !== 'comment') return;
  const text = doc.text;
  if (text.startsWith('/**') && text.includes('@template'))
    return joinJsDocLines(jsDocTagText(text));
}

function hasTemplateParameter(node: SyntaxNode, typeNames: ReadonlySet<string>): boolean {
  const text = templateText(documentationNode(node));
  if (!text) return false;
  for (const { names } of templateParameters(text)) {
    if (names.some((name) => typeNames.has(name))) return true;
  }
  return false;
}

export function isDocFunctionDeclaration(node?: SyntaxNode) {
  return node?.type === 'function_declaration' || node?.type === 'generator_function_declaration';
}

/** Both a documentation reference and a receiver annotation must respect
 * lexical aliases and template parameters before looking for a class. */
export function jsDocTypeShadows(nodes?: readonly SyntaxNode[], imports?: DocImportContext) {
  let aliases = nodes && jsDocAliasShadows(nodes, imports);
  return (
    node: SyntaxNode,
    names: readonly string[],
    container?: string,
    containers?: ReadonlyMap<string, ArrayClaim>,
  ) => {
    const fileAliases = (aliases ??= jsDocAliasShadows(
      node.tree.rootNode.descendantsOfType('comment'),
    ));
    const typeNames = new Set(names);
    for (let scope: SyntaxNode | null = node; scope; scope = scope.parent) {
      const scopeKey = sourceRangeKey(syntheticCapture('', scope, '').range);
      const shadowsContainer = container && containers?.get(`${container}:${scopeKey}`);
      if (shadowsContainer) return shadowsContainer;
      if (hasTemplateParameter(scope, typeNames)) {
        if (
          scope.type === 'class' ||
          scope.type === 'class_declaration' ||
          scope.type === 'method_definition' ||
          isDocFunctionDeclaration(scope)
        )
          return 'parameter';
        return true;
      }
      const local = fileAliases.scopes.get(scopeKey);
      const declared = fileAliases.declared?.get(scopeKey);
      if (aliasShadows(typeNames, container, local, declared)) return true;
      if (!typeNames.size) return false;
    }
    return false;
  };
}

// Check the union before reading [] so T | null[] remains ambiguous.
function templateArm(text: string) {
  for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth++) {
    const value = stripOuterBalancedParens(text);
    // A prefix describes nullability. A bare ? in a union is an unknown
    // type, so dropping it would invent an owner for ? | T.
    if (value.startsWith('?') || value.startsWith('!')) {
      text = value.slice(1).trimStart();
      if (text.startsWith('|')) return;
      continue;
    }
    if (!value.includes('|')) return value;
    const arms = nonNullableArms(value);
    if (arms.length !== 1) return;
    if (arms[0] === text) return text;
    text = arms[0];
  }
}

function templateArrayPath(type: string) {
  let parameter = templateArm(type)?.replace(/\s+/gu, '');
  if (!parameter) return;
  // The [] suffix has no lexical container name.
  const dimensions: (string | undefined)[] = [];
  for (let depth = 0; depth < MAX_CHAIN_DEPTH; depth++) {
    const element = jsDocArrayElement(parameter);
    if (!element) break;
    dimensions.push(ARRAY_APPLICATION.exec(parameter)?.[1]);
    parameter = templateArm(element);
    if (!parameter) return;
  }
  return { parameter, dimensions };
}

// A named argument can be the surrounding function's template instead
// of a class with the same name in the module.
function boundApplication(
  type: string,
  path: ReturnType<typeof templateArrayPath>,
  resolve: (parameter: string) => string | undefined,
  depth = 0,
) {
  const head = path && tsAppliedName(path.parameter);
  const args = head && typeApplicationArguments(path.parameter);
  if (!args) return type;
  const supplied = args.map((arg) => {
    const inner = templateArrayPath(arg);
    const bound = inner && resolve(inner.parameter);
    if (!bound && inner?.parameter.includes('<')) {
      // A deeper argument can still hide a class with the template name.
      return depth < MAX_CHAIN_DEPTH ? boundApplication(arg, inner, resolve, depth + 1) : 'unknown';
    }
    return bound ? arraySpelling(bound, inner.dimensions) : arg;
  });
  if (supplied.every((arg, i) => arg === args[i])) return type;
  const value = head + '<' + supplied.join(',') + '>';
  return arraySpelling(value, path.dimensions);
}

function arraySpelling(type: string, dimensions: readonly (string | undefined)[]) {
  return dimensions.reduceRight(
    (item, container) => (container ? container + '<' + item + '>' : item + '[]'),
    type,
  );
}

// Check the namespace at the declaration, preserving the full bound for
// type lookup so a local class with the same final name cannot take its place.
function templateConstraintRoot(bound: string, importedNamespace: (root: string) => boolean) {
  if (bound.includes('<') || !isNamedType(bound)) return;
  const dot = bound.indexOf('.');
  if (dot < 0) return bound;
  const root = bound.slice(0, dot);
  if (importedNamespace(root)) return root;
}

/** A constraint applies only to the first parameter in a comma-separated tag. */
export function jsDocTemplateBound(
  text: string,
  declaration: SyntaxNode,
  scope: string | undefined,
  shadowed: ReturnType<typeof jsDocTypeShadows>,
  capture: ReturnType<typeof jsDocArrayTypeCaptures>,
  ordinary: ReturnType<typeof jsDocArrayTypeCaptures>,
  importedNamespace: (root: string) => boolean,
): ReturnType<typeof jsDocArrayTypeCaptures> {
  const bounds = new Map<string, string>();
  for (const { bound, names } of templateParameters(joinJsDocLines(text))) {
    const root = bound && templateConstraintRoot(bound, importedNamespace);
    const supported = scope && bound && root && !shadowed(declaration, [root]);
    for (const [index, name] of names.entries())
      bounds.set(name, index === 0 && supported && !bounds.has(name) ? bound : 'unknown');
  }
  function projectDimensions(
    node: SyntaxNode,
    target: string,
    dimensions: readonly (string | undefined)[],
  ) {
    const origin = declaration.parent ?? declaration;
    let projected = target;
    let result: CaptureMatch | undefined;
    for (let i = dimensions.length - 1; i >= 0; i--) {
      const container = dimensions[i];
      projected = container ? `${container}<${projected}>` : `${projected}[]`;
      if (!container && i > 0) continue;
      result = capture(node, projected, origin);
      // A local Array class owns its methods even inside a built-in array.
      // A JSDoc alias does not prove the identity of a same-named class.
      if (!container || !result['@jsdoc.shadowed-array']) continue;
      if (result['@type-binding.untyped']) return result;
      projected = shadowed(declaration, [container]) ? 'unknown' : container;
      result = undefined;
    }
    if (target === 'unknown' && result) return;
    return result ?? capture(node, projected, origin);
  }
  return (node, type) => {
    const path = templateArrayPath(type);
    const target = path && bounds.get(path.parameter);
    // Only named template parameters can hide a type from the surrounding scope.
    if (!target)
      return ordinary(
        node,
        boundApplication(type, path, (name) => bounds.get(name)),
      );
    if (!scope) return capture(node, path.dimensions.length ? type : 'unknown');
    const result = projectDimensions(node, target, path.dimensions);
    if (!result) return capture(node, type);
    return {
      ...result,
      '@type.lookup-scope': syntheticCapture('@type.lookup-scope', node, scope),
    };
  };
}

/** The element hook sees only the spelling. Retain the lexical decision with its JSDoc binding. */
export function jsDocArrayTypeCaptures(
  matches: readonly CaptureMatch[],
  shadowed = jsDocTypeShadows(),
  context?: DocTypes,
) {
  let containers: ReadonlyMap<string, ArrayClaim> | undefined;
  return (node: SyntaxNode, type: string, scope = node): CaptureMatch => {
    const capture = syntheticCapture('@type-binding.type', node, type);
    const result = { '@type-binding.type': capture };
    if (!jsDocArrayElement(type)) return context?.project?.(capture, scope) ?? result;
    const container = ARRAY_APPLICATION.exec(type.replace(/\s+/gu, ''))?.[1];
    if (container) containers ??= arrayContainerShadows(matches, node.tree.rootNode);
    const shadow = shadowed(
      scope,
      Array.from(type.matchAll(TYPE_NAMES), (match) => match[0]),
      container,
      containers,
    );
    if (!shadow) return context?.project?.(capture, scope) ?? result;
    // A local container owns the call. Normalizing ReadonlyArray<Item>
    // as a built-in would transfer its methods to Item.
    const owner = container && shadowed(scope, [container], container, containers);
    if (container && owner && owner !== 'opaque' && !shadowed(scope, [container])) {
      return {
        '@type-binding.type': { ...capture, text: container },
        '@jsdoc.shadowed-array': syntheticCapture('@jsdoc.shadowed-array', node, '1'),
      };
    }
    return untypedDocBinding(capture, true);
  };
}
