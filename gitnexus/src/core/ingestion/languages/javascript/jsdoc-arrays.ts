import { makeScopeId, type Capture, type CaptureMatch, type NameClaim } from 'gitnexus-shared';
import type { ElementAccessRoute } from '../../scope-resolution/contract/scope-resolver.js';
import { MAX_CHAIN_DEPTH } from '../../utils/call-analysis.js';
import { tsAwaitedType } from '../typescript/awaited.js';
import { buildImportMatch } from '../typescript/import-decomposer.js';
import { nonNullableArms } from '../typescript/interpret.js';
import { stripOuterBalancedParens } from './union-receiver.js';
import { sourceRangeKey, syntheticCapture, type SyntaxNode } from '../../utils/ast-helpers.js';
import {
  canonicalTypeScriptName,
  JS_IDENT_PART as IDENTIFIER,
  SIMPLE_IDENT_RE,
} from '../typescript/identifiers.js';
import { localDocType, recordDocTypes, type DocType, type DocTypes } from './jsdoc-typedefs.js';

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
  if (claim.isParameter) return;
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
const IMPORT_TAG = new RegExp(String.raw`${TAG_START}import\s`, 'gmu');
const JSDOC_ALIAS = new RegExp(String.raw`${TAG_START}(typedef|callback)\s+`, 'gmu');
const ALIAS_NAME = new RegExp(String.raw`\s*(${IDENTIFIER})(?=\s|\*/|$)`, 'uy');

/**
 * The binding list of each `@import … from '…'` tag: the text between the tag
 * and the first `from` that is followed by a quote. A tag ends at the next `@`.
 * Scanned tag by tag, so the cost stays linear in the comment's length.
 */
export function* jsDocImportBindings(text: string): Iterable<string> {
  for (const tag of text.matchAll(IMPORT_TAG)) {
    const rest = text.slice(tag.index + tag[0].length);
    const nextTag = rest.indexOf('@');
    const scope = nextTag < 0 ? rest : rest.slice(0, nextTag);
    const from = /\sfrom\s+['"]/u.exec(scope);
    if (from) yield scope.slice(0, from.index).trim();
  }
}

const IMPORTED_TYPE_NAME = new RegExp(
  String.raw`(?:^|[\s{,])(${IDENTIFIER})(?=\s*(?:[,}]|$))`,
  'gu',
);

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

function* jsDocArrayNames(text: string): Iterable<string> {
  const tags = jsDocTagText(text);
  for (const tag of tags.matchAll(JSDOC_ALIAS)) {
    const start = tag.index + tag[0].length;
    const type =
      tag[1] === 'typedef' && tags[start] === '{' ? extractBalancedBraces(tags, start) : undefined;
    if (type === null) continue;
    ALIAS_NAME.lastIndex = type?.end ?? start;
    const name = ALIAS_NAME.exec(tags)?.[1];
    if (name) yield name;
  }
  if (tags.includes('@import')) yield* importNamesInTags(tags);
}

export function* jsDocImportNames(text: string): Iterable<string> {
  if (text.startsWith('/**')) yield* importNamesInTags(jsDocTagText(text));
}

function* importNamesInTags(text: string): Iterable<string> {
  // @import introduces the local name after "as", or the original name if unaliased.
  for (const bindings of jsDocImportBindings(joinJsDocLines(text))) {
    for (const [, name] of bindings.matchAll(IMPORTED_TYPE_NAME)) {
      yield name;
    }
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
  return buildImportMatch(doc, {
    kind: 'named-alias',
    alias,
    name: target.name,
    source: target.source,
    typeOnly: true,
    atNode: doc,
  });
}

interface DocImportContext extends DocTypes {
  owner: (block: SyntaxNode) => SyntaxNode | undefined;
}

type DocAliases = Map<string, DocType | { kind: 'import'; match: CaptureMatch } | undefined>;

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
      return target?.kind === 'import' ? true : target;
    }
  };
}

function docProjection(filePath: string, lookup: ReturnType<typeof docTypeLookup>) {
  return (capture: Capture, origin: SyntaxNode) => {
    if (/[|?!()]/u.test(capture.text)) return;
    const path = templateArrayPath(capture.text);
    // The outer generic container was checked by jsDocArrayTypeCaptures.
    // Further dimensions must be explicit [] before we can flatten them.
    if (!path || path.dimensions.some((container, i) => i > 0 && container)) return;
    let suffix = '[]'.repeat(path.dimensions.length);
    let alias = lookup(origin, path.parameter);
    for (
      let depth = 0;
      alias && alias !== true && !alias.fields.length && depth < MAX_CHAIN_DEPTH;
      depth++
    ) {
      const { head, range, owner } = alias;
      const next = lookup(owner, head.ref.text);
      if (!next) return;
      suffix += head.type.text.slice(head.ref.text.length);
      if (next === true || next.fields.length) {
        const scope = makeScopeId({ filePath, range, kind: 'Class' });
        return {
          '@type-binding.type': {
            ...capture,
            name: '@type-binding.type',
            text: head.ref.text + suffix,
          },
          '@type.lookup-scope': { ...capture, name: '@type.lookup-scope', text: scope },
        };
      }
      alias = next;
    }
  };
}

function addDocImports(
  aliases: DocAliases,
  claims: NameClaim[],
  out: CaptureMatch[],
  types: DocType[],
  lookup: ReturnType<typeof docTypeLookup>,
) {
  // A value can share a typedef's name. A second type in the same scope
  // makes the imported owner ambiguous, so leave its name shadowed.
  for (const claim of claims) {
    const name = canonicalTypeScriptName(claim.name);
    if (!claim.isParameter && claim.purpose !== 'value' && aliases.has(name))
      aliases.set(name, undefined);
  }
  for (const [name, match] of aliases) {
    if (!match) continue;
    const range = match.kind === 'import' ? match.match['@import.statement'].range : match.range;
    if (
      match.kind === 'binding' &&
      !match.fields.length &&
      !lookup(match.owner, match.head.ref.text)
    ) {
      aliases.set(name, undefined);
      continue;
    }
    // The typedef still owns the name if its import cannot be resolved.
    claims.push({ name, range, kind: match.kind, purpose: 'type', hoisted: true });
    if (match.kind === 'binding') types.push(match);
    else out.push(match.match);
  }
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
    // A class or import ends the outward search for its type. Value-only
    // locals cannot hide a typedef from the enclosing scope.
    for (const claim of claims) {
      if (claim.purpose === 'value' || claim.isParameter) continue;
      const names = declared.get(key) ?? new Set<string>();
      names.add(canonicalTypeScriptName(claim.name));
      declared.set(key, names);
    }
    if (!aliases) continue;
    pending.push({ index, capture, entry, aliases, claims });
  }
  const lookup = docTypeLookup(scopes, declared);
  for (const { index, capture, entry, aliases, claims } of pending) {
    addDocImports(aliases, claims, out, types, lookup);
    out[index] = {
      ...capture,
      '@scope.name-claims': { ...entry, text: JSON.stringify(claims) },
    };
  }
  if (types.length) {
    context.project = docProjection(context.filePath, lookup);
    recordDocTypes(root, types, context);
  }
  return declared;
}

function docAlias(doc: SyntaxNode, name: string, owner: SyntaxNode) {
  const match = forwardedType(doc, name);
  return match ? { kind: 'import' as const, match } : localDocType(doc, name, owner);
}

function jsDocAliasShadows(nodes: readonly SyntaxNode[], imports?: DocImportContext) {
  const scopes = new Map<string, DocAliases>();
  for (const doc of nodes) {
    if (doc.type !== 'comment' || !doc.text.startsWith('/**') || !doc.parent) continue;
    const names = Array.from(jsDocArrayNames(doc.text));
    if (!names.length) continue;
    const owner = imports?.owner(doc.parent);
    const key = sourceRangeKey(syntheticCapture('', owner ?? doc.parent, '').range);
    const aliases: DocAliases = scopes.get(key) ?? new Map();
    const alias = owner && names.length === 1 ? docAlias(doc, names[0], owner) : undefined;
    for (const name of names) {
      aliases.set(name, aliases.has(name) ? undefined : alias);
    }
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
  let openIdx = start;
  while (openIdx < text.length && /\s/u.test(text[openIdx])) openIdx++;
  if (text[openIdx] !== '{') return null;
  let depth = 1;
  let i = openIdx + 1;
  while (i < text.length) {
    const ch = text[i];
    // Outside literals a new tag ends a broken type and only Unicode
    // escapes are legal. An escaped quote must not open another string.
    if (ch === '\\' && text[i + 1] !== 'u') return null;
    const after = skipQuotedLiteral(text, i);
    if (after === null || ch === '@') return null;
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    if (depth === 0) break;
    i = Math.max(i + 1, after);
  }
  if (depth || !hasValidBraceCloseFollow(text, i)) return null;
  return { content: text.slice(openIdx + 1, i).trim(), end: i + 1 };
}

const TYPE_NAMES = new RegExp(IDENTIFIER, 'gu');
const TEMPLATE_TAG = new RegExp(String.raw`${TAG_START}template\s+`, 'gmu');
const TEMPLATE_PARAMETERS = new RegExp(
  String.raw`^\s*\[?(${IDENTIFIER}(?:\s*,\s*${IDENTIFIER})*)`,
  'u',
);

// Only the leading brace group constrains the first parameter. A description
// may contain examples, inline links and more brace groups.
function* templateParameters(text: string) {
  for (const tag of text.matchAll(TEMPLATE_TAG)) {
    const start = tag.index + tag[0].length;
    const constraint = text[start] === '{' ? extractBalancedBraces(text, start) : undefined;
    if (constraint === null) continue;
    const names = TEMPLATE_PARAMETERS.exec(text.slice(constraint?.end ?? start))?.[1];
    if (names) yield { bound: constraint?.content, names: splitCommaList(names) };
  }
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
      if (hasTemplateParameter(scope, typeNames)) return true;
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

/** A constraint applies only to the first parameter in a comma-separated tag. */
export function jsDocTemplateBound(
  text: string,
  declaration: SyntaxNode,
  scope: string | undefined,
  shadowed: ReturnType<typeof jsDocTypeShadows>,
  capture: ReturnType<typeof jsDocArrayTypeCaptures>,
  ordinary: ReturnType<typeof jsDocArrayTypeCaptures>,
): ReturnType<typeof jsDocArrayTypeCaptures> {
  const bounds = new Map<string, string>();
  for (const { bound, names } of templateParameters(joinJsDocLines(text))) {
    const supported =
      scope && bound && SIMPLE_IDENT_RE.test(bound) && !shadowed(declaration, [bound]);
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
    if (!target) return ordinary(node, type);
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
    return {
      ...result,
      '@jsdoc.shadowed-array': syntheticCapture('@jsdoc.shadowed-array', node, '1'),
      // A template can be declared on an enclosing function. Preserve its
      // annotation, but never promote a hidden element to the array's owner.
      '@type-binding.untyped': syntheticCapture('@type-binding.untyped', node, '1'),
    };
  };
}
