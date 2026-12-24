/**
 * `emitScopeCaptures` for JavaScript.
 *
 * Adapts `emitTsScopeCaptures` for the JavaScript grammar:
 *
 *   1. **JS grammar** — uses `tree-sitter-javascript` instead of
 *      `tree-sitter-typescript`. The JS scope query is a subset of the
 *      TypeScript one (TypeScript-only node types dropped).
 *
 *   2. **CJS `require()` decomposition** — `const { X } = require('./m')`
 *      and `const X = require('./m')` are walked in a post-query pass and
 *      synthesized as `@import.kind/name/alias/source` markers so that
 *      `interpretJsImport` can recover a `ParsedImport` using the same
 *      shape as the TypeScript ESM decomposer.
 *
 *   3. **JSDoc type bindings** — JavaScript has no static type annotations
 *      so `@type-binding.parameter` / `@type-binding.return` must be
 *      inferred from leading JSDoc comments. A lightweight regex scanner
 *      (`parseJsDocParams` / `parseJsDocReturn`) extracts `@param {T} n`
 *      and `@returns {T}` tags and emits synthetic captures positioned on
 *      the annotated function node. `@type {T}` on a class FIELD is the same
 *      story one level down — it is the only way JavaScript can declare a
 *      field's type at all — and emits `@type-binding.class-field` (#2833).
 *
 *   4. **Shared synthesis passes** — Map tuple slots and instanceof guards use
 *      the same capture rules as TypeScript.
 *
 * Derives captures from its inputs and records CommonJS classification for
 * immediate side-channel collection. Performs no I/O.
 */

import { setTreeParseContext } from '../../file-parse-context.js';
import {
  recordCommonJsModuleKind,
  recordConditionalEsmExports,
} from '../typescript/module-kind.js';
import type { Capture, CaptureMatch } from 'gitnexus-shared';
import { anonymousDefaultClassKeyword } from '../../class-extractors/configs/typescript-javascript.js';
import { synthesizeTsJsClassIdentity } from '../typescript/class-identity.js';
import {
  findNodeAtRange,
  nodeToCapture,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { collectEsmExportEvidence, addEsmExportMarkerCaptures } from '../../ts-js-export-marker.js';
import { splitImportStatement } from '../typescript/import-decomposer.js';
import { getJsParser, getJsScopeQuery, jsCachedTreeMatchesGrammar } from './query.js';
import { computeTsArityMetadata } from '../typescript/arity-metadata.js';
import { closureFieldInitializer } from '../typescript/callable-fields.js';
import { synthesizeTsReceiverBinding } from '../typescript/receiver-binding.js';
import {
  JS_IDENT_PART,
  collectObjectPatternFields,
  createParamFieldEmitter,
  captureDestructuredParamNames,
  recordParamAccessGuards,
  providesObjectDefault,
  type EmitParamField,
  normalizeDestructureParamType,
  synthesizeJsDestructuredParamDefaults,
  type DestructuredParamField,
} from '../typescript/param-destructuring.js';
import {
  canonicalTypeScriptName,
  methodPropertyName,
  isArrayElementIndex,
  numericLiteralValue,
} from '../typescript/identifiers.js';
import { jsDocArrayTypeCaptures } from './jsdoc-arrays.js';
import { unboundCallableName } from '../typescript/unbound-callables.js';
import { isArrayMethodCallbackArrow } from '../typescript/array-callback.js';
import {
  findSelfOrAncestorOfType,
  findSelfOrAncestorOfTypes,
  isStaticClassFieldBinding,
  synthesizeForOfMapTupleBindings,
  capturePropertyOwner,
  captureTsJsMethodReturn,
} from '../typescript/captures.js';
import { reducesToContainedType } from '../typescript/interpret.js';

/** JavaScript's spelling of a class-field declaration — the TypeScript grammar
 *  calls the same construct `public_field_definition`. Named here, not in the
 *  shared predicate, so each literal is checked against the grammar of the file
 *  it lives in (`grammar-literal-validation`). */
const JS_CLASS_FIELD_DEFINITION_TYPES: ReadonlySet<string> = new Set(['field_definition']);
import { hasKeyword } from '../../field-extractors/configs/helpers.js';
import { synthesizeCjsModuleExports } from '../typescript/cjs-module-exports.js';
import { synthesizeTsLocalImports } from '../typescript/local-loaders.js';
import {
  fixedNodeModuleFormat,
  isShadowedCjsExportAssignment,
  isUnexportedMemberAssignmentValue,
  isUndeclarableThisMemberValue,
} from '../typescript/cjs-export-assignment.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { synthesizeCallableFlowCaptures } from '../../utils/callable-flow-captures.js';
import { indexNamedTree } from '../../utils/named-tree.js';
import {
  callableAssignment,
  type PropertyLoopContext,
} from '../typescript/property-assignment-loop.js';
import type { ElementIndexEvidence } from '../../utils/call-analysis.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';

import {
  deriveDefaultExportHocName,
  isBlockedDefaultExportHoc,
  isBlockedPairCallbackRegistration,
  isDefaultExportHocFunctionNode,
} from '../../ts-js-hoc-utils.js';

/**
 * Only an integral Number literal below the maximum array length proves an
 * index. A fraction, an overflowing literal or the length limit is a named property.
 */
export function jsSubscriptSelectsElement(subscript: SyntaxNode): boolean {
  const key = subscript.childForFieldName('index');
  const value = key?.type === 'number' ? numericLiteralValue(key.text) : undefined;
  return isArrayElementIndex(value);
}

/** JS function-like node types that may carry a synthesized `this` binding.
 *  Kept in sync with the `@scope.function` patterns in `query.ts`. */
export const FUNCTION_NODE_TYPES = [
  'method_definition',
  'arrow_function',
  'function_expression',
  'function_declaration',
  'generator_function_declaration',
  // The EXPRESSION form (`const g = function* () {}`) — see the matching note
  // in `typescript/captures.ts`.
  'generator_function',
  'class_static_block',
] as const;

/** Nodes whose `statement_block` child is their BODY, not a nested block. */
const JS_FUNCTION_BODY_OWNER_TYPES: ReadonlySet<string> = new Set(FUNCTION_NODE_TYPES);

/** Direct-child node types that create a BINDING in their enclosing block.
 *  `variable_declaration` (`var`) is deliberately absent: it hoists past the
 *  block to the function, so a block containing only `var` binds nothing. */
const BLOCK_BINDING_CHILD_TYPES: ReadonlySet<string> = new Set([
  'lexical_declaration',
  'class_declaration',
  'function_declaration',
  'generator_function_declaration',
]);

/** True when `block` directly declares a name, i.e. it is a real environment
 *  record rather than punctuation. A block that binds nothing is transparent to
 *  every scope-chain walk — a lookup finds nothing in it and continues to the
 *  parent — so emitting a scope for it costs tree size and walk depth and buys
 *  exactly nothing. Only DIRECT children count: a declaration in a nested block
 *  belongs to that block, which gets its own scope by the same rule. */
const blockDeclaresBinding = (block: SyntaxNode): boolean => {
  for (let i = 0; i < block.namedChildCount; i++) {
    const child = block.namedChild(i);
    if (child !== null && BLOCK_BINDING_CHILD_TYPES.has(child.type)) return true;
  }
  return false;
};

/** Declaration anchors that carry function-like arity metadata. */
const FUNCTION_DECL_TAGS = ['@declaration.method', '@declaration.function'] as const;

/** Callsite anchors that should carry `@reference.arity` + param types. */
const CALL_TAGS = [
  '@reference.call.free',
  '@reference.call.member',
  '@reference.call.constructor',
] as const;

const JS_CALLABLE_CAPTURE_OPTIONS = {
  functionNodeTypes: new Set<string>(FUNCTION_NODE_TYPES),
  callNodeTypes: new Set(['call_expression']),
  parameterListNodeTypes: new Set(['formal_parameters', 'arguments']),
  parameterNodeTypes: new Set(['identifier', 'rest_pattern', 'assignment_pattern']),
  bindingNodeTypes: new Set(['variable_declarator']),
  assignmentNodeTypes: new Set(['assignment_expression', 'augmented_assignment_expression']),
  extractAssignment: callableAssignment,
  identifierNodeTypes: new Set([
    'identifier',
    'property_identifier',
    'shorthand_property_identifier_pattern',
    'private_property_identifier',
  ]),
} as const;

function pickFirstDefined(grouped: CaptureMatch, tags: readonly string[]): Capture | undefined {
  for (const tag of tags) {
    const cap = grouped[tag];
    if (cap !== undefined) return cap;
  }
  return undefined;
}

function pickFirstNode(
  groupedNodes: Record<string, SyntaxNode | undefined>,
  tags: readonly string[],
): SyntaxNode | undefined {
  for (const tag of tags) {
    const node = groupedNodes[tag];
    if (node !== undefined) return node;
  }
  return undefined;
}

/** Filter `@reference.read.member` in non-read contexts (same logic as TS). */
function shouldEmitReadMember(memberNode: SyntaxNode): boolean {
  const parent = memberNode.parent;
  if (parent === null) return true;
  switch (parent.type) {
    case 'call_expression':
      return parent.childForFieldName('function')?.id !== memberNode.id;
    case 'new_expression':
      return parent.childForFieldName('constructor')?.id !== memberNode.id;
    case 'assignment_expression':
    case 'augmented_assignment_expression':
      return parent.childForFieldName('left')?.id !== memberNode.id;
    case 'jsx_self_closing_element':
    case 'jsx_opening_element':
      return parent.childForFieldName('name')?.id !== memberNode.id;
    default:
      return true;
  }
}

/** Find the first JS function-like node at the given range.
 *  Prefers the threaded anchor node (walk up its parent chain) so the common
 *  case avoids a root re-scan; falls back to a range scan from root only when
 *  the anchor isn't a function-like (or isn't supplied). */
function findFunctionNode(
  rootNode: SyntaxNode,
  range: Capture['range'],
  anchorNode?: SyntaxNode,
): SyntaxNode | null {
  const fromAnchor = findSelfOrAncestorOfTypes(anchorNode, FUNCTION_NODE_TYPES);
  if (fromAnchor !== null) return fromAnchor;
  for (const nodeType of FUNCTION_NODE_TYPES) {
    const n = findNodeAtRange(rootNode, range, nodeType);
    if (n !== null) return n;
  }
  return null;
}

/** Infer a callsite argument's static type from literal shapes. */
function inferArgType(argNode: SyntaxNode): string {
  switch (argNode.type) {
    case 'number':
      return 'number';
    case 'string':
    case 'template_string':
      return 'string';
    case 'true':
    case 'false':
      return 'boolean';
    case 'null':
      return 'null';
    case 'undefined':
      return 'undefined';
    case 'array':
      return 'Array';
    case 'object':
      return 'object';
    case 'regex':
      return 'RegExp';
    case 'new_expression': {
      const ctor = argNode.childForFieldName('constructor');
      return ctor?.text ?? '';
    }
    default:
      return '';
  }
}

// ─── JSDoc type binding synthesis ────────────────────────────────────────

interface JsDocMember {
  readonly optional?: boolean;
  readonly path: readonly string[];
  readonly type: string;
}

interface JsDocParam extends JsDocMember {
  readonly name: string;
}

const JSDOC_PARAM_DOTTED = String.raw`${JS_IDENT_PART}(?:\.${JS_IDENT_PART})*`;
const JSDOC_PARAM_PATH_RE = new RegExp(
  String.raw`^(?:\[\s*(${JSDOC_PARAM_DOTTED})\s*(?:=[^\]]*)?\]|(${JSDOC_PARAM_DOTTED}))(?=\s|$)`,
  'u',
);
const RECORD_KEY_RE = new RegExp(String.raw`^(${JS_IDENT_PART})(\?)?\s*:`, 'u');

function hasValidBraceCloseFollow(text: string, closeIdx: number): boolean {
  let after = closeIdx + 1;
  while (after < text.length && (text[after] === ' ' || text[after] === '\t')) after++;
  return text[after] !== '}' && text[after] !== '{';
}

function scanQuotedLiteralEnd(text: string, openIdx: number): number | null {
  const quote = text[openIdx];
  let i = openIdx + 1;
  while (i < text.length) {
    if (text[i] === quote) return i;
    // A backslash escapes the character after it.
    i += text[i] === '\\' ? 2 : 1;
  }
  return null;
}

function isQuoteChar(ch: string): boolean {
  return ch === '"' || ch === "'" || ch === '`';
}

/**
 * Scan balanced `{...}` braces starting at `openIdx`. Rejects unbalanced
 * delimiters or malformed extra closing braces (`{{ a: A }}} opts`) cleanly.
 */
function extractBalancedBraces(
  text: string,
  openIdx: number,
): { content: string; end: number } | null {
  let depth = 0;
  let i = openIdx;
  while (i < text.length) {
    const ch = text[i];
    if (isQuoteChar(ch)) {
      const endQuote = scanQuotedLiteralEnd(text, i);
      if (endQuote === null) return null;
      i = endQuote + 1;
      continue;
    }
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    if (depth < 0 || (depth === 0 && !hasValidBraceCloseFollow(text, i))) return null;
    if (depth === 0) {
      return { content: text.slice(openIdx + 1, i).trim(), end: i + 1 };
    }
    i++;
  }
  return null;
}

/** `{Type} name` of one tag, or null when the tag has no balanced type or no name after it. */
function parseTypedParamTag(
  body: string,
  afterTag: number,
): { param: JsDocParam; end: number } | null {
  const brace = /^\s+\{/.exec(body.slice(afterTag));
  if (brace === null) return null;
  const extracted = extractBalancedBraces(body, afterTag + brace[0].length - 1);
  if (extracted === null || extracted.content === '') return null;

  // Require whitespace after closing brace, allowing optional JSDoc line wrap (`* `).
  const rest = body.slice(extracted.end);
  const wsMatch = /^(?:[ \t]+|\r?\n[ \t]*\*?[ \t]*)/.exec(rest);
  if (wsMatch === null) return null;
  const nameMatch = JSDOC_PARAM_PATH_RE.exec(rest.slice(wsMatch[0].length));
  if (nameMatch === null) return null;

  const parts = (nameMatch[1] ?? nameMatch[2]).split('.');
  const param = {
    type: extracted.content,
    name: parts[0],
    optional: nameMatch[1] !== undefined,
    path: parts.slice(1),
  };
  return { param, end: extracted.end };
}

/**
 * A tag the typed form did not accept (`@param x text`, `@param {T}` without a
 * name, ...). It still takes a slot in the tag list, so it is kept with an empty
 * type: nothing binds from it, but the tags after it keep their index.
 */
function untypedParamTag(body: string, afterTag: number): JsDocParam {
  const nameMatch = JSDOC_PARAM_PATH_RE.exec(body.slice(afterTag).trimStart());
  const parts = (nameMatch?.[1] ?? nameMatch?.[2] ?? '').split('.');
  return { type: '', name: parts[0], optional: nameMatch?.[1] !== undefined, path: parts.slice(1) };
}

/**
 * Every `@param` tag of a JSDoc comment (incl. dotted paths and inline records),
 * in source order. `@arg` and `@argument` are the same tag for TypeScript
 * (`parseTag` in its parser), and a tag without a usable type still counts.
 */
function parseJsDocParams(text: string): readonly JsDocParam[] {
  const results: JsDocParam[] = [];
  const tagRe = /@(?:param|arg|argument)(?=\s|$)/g;
  // The comment terminator is a token boundary even without preceding whitespace.
  const body = text.endsWith('*/') ? text.slice(0, -2) : text;
  for (let m = tagRe.exec(body); m !== null; m = tagRe.exec(body)) {
    const afterTag = m.index + m[0].length;
    const typed = parseTypedParamTag(body, afterTag);
    results.push(typed?.param ?? untypedParamTag(body, afterTag));
    if (typed) tagRe.lastIndex = typed.end;
  }
  return results;
}

const MAX_JSDOC_RECORD_DEPTH = 6;

interface DelimCounts {
  brace: number;
  angle: number;
  paren: number;
  bracket: number;
}

const OPEN_DELIM_KEY = new Map<string, keyof DelimCounts>([
  ['{', 'brace'],
  ['<', 'angle'],
  ['(', 'paren'],
  ['[', 'bracket'],
]);

const CLOSE_DELIM_KEY = new Map<string, keyof DelimCounts>([
  ['}', 'brace'],
  ['>', 'angle'],
  [')', 'paren'],
  [']', 'bracket'],
]);

function isAtTopDelim(counts: DelimCounts): boolean {
  return counts.brace === 0 && counts.angle === 0 && counts.paren === 0 && counts.bracket === 0;
}

function stepRecordDelimiters(ch: string, counts: DelimCounts): boolean {
  const openKey = OPEN_DELIM_KEY.get(ch);
  if (openKey !== undefined) {
    counts[openKey]++;
    return true;
  }
  const closeKey = CLOSE_DELIM_KEY.get(ch);
  if (closeKey === undefined) return true;
  if (closeKey === 'brace' || closeKey === 'bracket') {
    if (counts[closeKey] === 0) return false;
    counts[closeKey]--;
  } else {
    counts[closeKey] = Math.max(0, counts[closeKey] - 1);
  }
  return true;
}

/** The index after a quoted literal that opens at `i`; `i` itself when no literal
 * opens there; null when the literal never closes. */
function skipQuotedLiteral(inner: string, i: number): number | null {
  if (!isQuoteChar(inner[i])) return i;
  const endQuote = scanQuotedLiteralEnd(inner, i);
  return endQuote === null ? null : endQuote + 1;
}

/** One unquoted character of a record value: the index where the value ends, null
 * for a delimiter that does not match, undefined to go on. The `>` of `=>` is skipped. */
function recordValueStep(
  inner: string,
  i: number,
  start: number,
  counts: DelimCounts,
): number | null | undefined {
  const ch = inner[i];
  if (ch === '>' && i > start && inner[i - 1] === '=') return undefined;
  if (isAtTopDelim(counts) && (ch === ',' || ch === ';')) return i;
  return stepRecordDelimiters(ch, counts) ? undefined : null;
}

/** Scan a single balanced inline JSDoc record value up to top-level `,` or `;`. */
function scanRecordValueEnd(inner: string, start: number): number | null {
  const counts: DelimCounts = { brace: 0, angle: 0, paren: 0, bracket: 0 };
  let i = start;
  while (i < inner.length) {
    const afterLiteral = skipQuotedLiteral(inner, i);
    if (afterLiteral === null) return null;
    if (afterLiteral === i) {
      const end = recordValueStep(inner, i, start, counts);
      if (end !== undefined) return end;
    }
    i = Math.max(afterLiteral, i + 1);
  }
  return isAtTopDelim(counts) ? inner.length : null;
}

function readNextRecordEntry(
  inner: string,
  fromIndex: number,
): { key: string; optional: boolean; valueStart: number } | null {
  let i = fromIndex;
  while (i < inner.length && /[\s,;]/.test(inner[i])) i++;
  if (i >= inner.length) return null;

  const keyMatch = RECORD_KEY_RE.exec(inner.slice(i));
  if (keyMatch === null) return null;
  i += keyMatch[0].length;
  while (i < inner.length && /\s/.test(inner[i])) i++;
  return { key: keyMatch[1], optional: keyMatch[2] !== undefined, valueStart: i };
}

function parseInlineRecordEntry(
  inner: string,
  fromIndex: number,
  depth: number,
  prefix: readonly string[],
  out: JsDocMember[],
): number | null {
  const entry = readNextRecordEntry(inner, fromIndex);
  if (entry === null) return null;
  const end = scanRecordValueEnd(inner, entry.valueStart);
  if (end === null) return null;

  const valText = inner.slice(entry.valueStart, end).trim();
  const nextPrefix = [...prefix, entry.key];
  if (valText.startsWith('{')) {
    out.push({ path: nextPrefix, type: 'Object', optional: entry.optional });
    if (parseJsDocInlineRecord(valText, depth + 1, nextPrefix, out) === null) return null;
  } else if (valText !== '') {
    out.push({ path: nextPrefix, type: valText, optional: entry.optional });
  }
  return end + 1;
}

/** Parse `{ a: Foo, b: { c: Bar } }` inline JSDoc object-record fields. */
function parseJsDocInlineRecord(
  rawType: string,
  depth = 0,
  prefix: readonly string[] = [],
  out: JsDocMember[] = [],
): JsDocMember[] | null {
  if (depth >= MAX_JSDOC_RECORD_DEPTH) return out;
  const trimmed = rawType.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;

  const inner = trimmed.slice(1, -1);
  let i = 0;
  for (;;) {
    while (i < inner.length && /[\s,;]/.test(inner[i])) i++;
    if (i >= inner.length) break;
    const next = parseInlineRecordEntry(inner, i, depth, prefix, out);
    if (next === null) return null;
    i = next;
  }
  return out;
}

/** Extract `@returns {Type}` or `@return {Type}` from a JSDoc comment. */
function parseJsDocReturn(text: string): string | null {
  const m = /@returns?\s+\{([^}]+)\}/.exec(text);
  return m ? m[1].trim() : null;
}

/** Extract `@type {Type}` from a JSDoc comment (variable-level annotation). */
function parseJsDocType(text: string): string | null {
  const m = /@type\s+\{([^}]+)\}/.exec(text);
  return m ? m[1].trim() : null;
}

interface JsDocHeritageEntry {
  readonly heritageKind: 'EXTENDS' | 'IMPLEMENTS';
  /** Emitted as `@reference.name` (qualified `ns.Base` when present, matching TS). */
  readonly emitName: string;
  readonly typeArguments: string;
}

const JSDOC_IDENT_PATH_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/;
const JSDOC_GENERIC_ARGS_RE = /^<[\w$.,<>\s]*>$/;
const UNBRACED_STOP_TRAILING = new Set(['|', '&', '(', '.', '[', '>', '<']);

function parseSingleJsDocHeritageType(
  raw: string,
  heritageKind: 'EXTENDS' | 'IMPLEMENTS',
): JsDocHeritageEntry | null {
  const trimmed = raw.trim();
  if (trimmed === '' || trimmed.length > JSDOC_TYPE_MAX_LENGTH) return null;

  const lt = trimmed.indexOf('<');
  const fullPath = lt === -1 ? trimmed : trimmed.slice(0, lt).trim();
  const typeArguments = lt === -1 ? '' : trimmed.slice(lt).trim();
  if (!JSDOC_IDENT_PATH_RE.test(fullPath)) return null;
  if (
    typeArguments !== '' &&
    (!JSDOC_GENERIC_ARGS_RE.test(typeArguments) ||
      typeArguments.slice(1, -1).trim() === '' ||
      scanBalancedGenericsEnd(typeArguments, 0) !== typeArguments.length)
  ) {
    return null;
  }

  return {
    heritageKind,
    emitName: fullPath,
    typeArguments,
  };
}

function scanBalancedGenericsEnd(line: string, start: number): number {
  let depth = 0;
  for (let i = start; i < line.length; i++) {
    const ch = line[i];
    if (ch === '<') depth++;
    else if (ch === '>') {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function parseUnbracedJsDocHeritage(
  rawLine: string,
  heritageKind: 'EXTENDS' | 'IMPLEMENTS',
): JsDocHeritageEntry | null {
  const line = rawLine.trim();
  if (line === '' || line.length > JSDOC_TYPE_MAX_LENGTH) return null;

  let end = 0;
  while (end < line.length && /[A-Za-z0-9_$.]/.test(line[end])) end++;
  if (end === 0) return null;

  let afterWs = end;
  while (afterWs < line.length && (line[afterWs] === ' ' || line[afterWs] === '\t')) afterWs++;
  if (line[afterWs] === '<') {
    const genEnd = scanBalancedGenericsEnd(line, afterWs);
    if (genEnd === -1) return null;
    end = genEnd;
    afterWs = end;
    while (afterWs < line.length && (line[afterWs] === ' ' || line[afterWs] === '\t')) afterWs++;
  }

  // Reject unbraced unions/intersections/calls (`A | B`, `A & B`, `import(...)`).
  if (afterWs < line.length && UNBRACED_STOP_TRAILING.has(line[afterWs])) return null;
  return parseSingleJsDocHeritageType(line.slice(0, end), heritageKind);
}

/**
 * Extract `@extends` / `@augments` and `@implements` references from a JSDoc
 * comment block (#1646). Supports braced (`@extends {Base}`), unbraced
 * (`@extends Base`), dotted namespaces (`ns.Base`), and generics (`Base<T>`).
 * Unions, inline `import(...)`, and structural/record types are declined.
 */
function parseJsDocHeritage(text: string): readonly JsDocHeritageEntry[] {
  const body = text.slice(3, text.endsWith('*/') ? -2 : undefined);
  const results: JsDocHeritageEntry[] = [];
  const tagRe = /@(extends|augments|implements)\b[ \t]+(?:\{([^}]*)\}|([^\r\n@{}]+))/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(body)) !== null) {
    const heritageKind: 'EXTENDS' | 'IMPLEMENTS' = m[1] === 'implements' ? 'IMPLEMENTS' : 'EXTENDS';
    const entry =
      m[2] !== undefined
        ? parseSingleJsDocHeritageType(m[2], heritageKind)
        : parseUnbracedJsDocHeritage(m[3], heritageKind);
    if (entry !== null) results.push(entry);
  }
  return results;
}

/**
 * A type REFERENCE, possibly qualified, generic, or unioned:
 * `Repo`, `Repo<User>`, `models.Repo`, `Handler<Req, Res>`, `Repo|null`,
 * `Repo<User> | null`.
 *
 * Applied only to a string already capped by {@link JSDOC_TYPE_MAX_LENGTH}:
 * the union and generic groups both nest quantifiers, so an unbounded
 * non-matching input is a backtracking hazard, and a docblock's `{…}` payload
 * is attacker-shaped text (it is whatever the file says).
 *
 * JSDoc's `{…}` payload is free text and carries shapes that are not
 * references at all — record types (`{{a: number}}`), function types
 * (`{function(string): void}`), the any-type `{*}`, parenthesized unions
 * (`{(Repo|Other)}`). None of those name a class, so a field annotated with
 * one is DECLINED rather than bound to whatever substring survives
 * normalization. (`parseJsDocType`'s `[^}]+` also truncates a record type at
 * its first `}`, which this rejects too.)
 */
/** Longest `@type {…}` payload considered. A type REFERENCE that names a class
 *  is far shorter; past this the string is a structural type or generated
 *  noise, which this pass declines anyway, and the cap is what keeps
 *  {@link JSDOC_TYPE_REFERENCE_RE}'s nested quantifiers off an unbounded
 *  input. */
const JSDOC_TYPE_MAX_LENGTH = 200;

const JSDOC_TYPE_REFERENCE_RE =
  /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\s*<[\w$.,<>\s]*>)?(?:\s*\|\s*[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*(?:\s*<[\w$.,<>\s]*>)?)*$/;

/**
 * The spelling a JSDoc `@type` should bind a class FIELD to, or `null` to
 * decline.
 *
 * The as-written spelling is returned, NOT a reduced one: `interpretJsTypeBinding`
 * carries `Repo<User>` through to `TypeRef.rawName` untouched (user generics are
 * not on `stripGeneric`'s wrapper list), and `resolveClassBindingForName` erases
 * the arguments to `Repo` at lookup time. That is the same erasure every other
 * language in #2833 relies on, so generics need no code here — verified, not
 * assumed, by the capture probe in that issue.
 *
 * Two declines:
 *   - `reducesToContainedType` — the container spellings whose interpretation
 *     would yield the ELEMENT (`Repo[]`, `Array<Repo>`, `Promise<Repo>`). See
 *     that predicate for why a field must not take its element's type.
 *   - anything that is not a type reference (see JSDOC_TYPE_REFERENCE_RE).
 *
 * The leading `?` / `!` nullability sigils are JSDoc-specific decoration with no
 * bearing on which class is named, so they are peeled first — `{?Repo}` binds
 * `Repo` exactly as `{Repo|null}` does.
 */
function jsDocFieldTypeSpelling(rawType: string): string | null {
  const spelling = rawType
    .trim()
    .replace(/^[?!]+/, '')
    .trim();
  if (spelling === '' || spelling.length > JSDOC_TYPE_MAX_LENGTH) return null;
  if (reducesToContainedType(spelling)) return null;
  if (!JSDOC_TYPE_REFERENCE_RE.test(spelling)) return null;
  return spelling;
}

/**
 * The identifier a JSDoc `@type` may bind a `field_definition` to, or `null` if
 * this field takes no docblock binding at all (#2833).
 *
 * Two refusals, and both are cheaper to answer than the docblock search they
 * gate, which is why they run before it:
 *
 *   - `static` fields are dropped, exactly as the query-driven annotation path
 *     drops them in `emitJsScopeCaptures` — a static member belongs to the class
 *     object and would silently RETYPE an instance field of the same name. The
 *     full cost of that trade, measured, is in `isStaticClassFieldBinding`
 *     (#2807). Re-checked here because the synthesis pass runs outside the
 *     match loop that applies it.
 *   - a name that is not a plain identifier (a computed key, a string key)
 *     names nothing `this.x` could look up.
 *
 * The JavaScript grammar names a field's name `property:`, not `name:`. `#priv`
 * arrives as `private_property_identifier`; TypeScript binds those under their
 * `#`-prefixed spelling, which is how `this.#priv` looks it up.
 */
function jsDocBindableFieldName(node: SyntaxNode): SyntaxNode | null {
  if (isStaticClassFieldBinding(node, JS_CLASS_FIELD_DEFINITION_TYPES)) return null;
  const nameNode = node.childForFieldName('property');
  if (
    nameNode === null ||
    (nameNode.type !== 'property_identifier' && nameNode.type !== 'private_property_identifier')
  ) {
    return null;
  }
  return nameNode;
}

/**
 * Emit the class-FIELD type binding a JSDoc `@type {T}` block declares (#2833).
 *
 * JavaScript has no type annotations, so a docblock is the only way a field
 * can declare one — and measured before this branch, `/** @type {Repo<User>} *​/
 * repo;` bound NOTHING, taking down the non-generic control (`{Plain}`) with
 * it. TypeScript's equivalent `repo: Repo<User>` has always bound, via the
 * `@type-binding.annotation` rule on `public_field_definition`; this reaches the
 * same DESTINATION from the docblock — an annotation-strength binding on the
 * enclosing Class scope, which is the only place `typeOfMemberOnClass` reads a
 * field's type — so the compound-receiver resolver finds it the way it always
 * has. No resolution-side change. See the tag note on the emit below for why
 * the marker is `class-field` rather than `annotation`.
 */
function emitJsDocFieldBinding(
  docComment: string,
  nameNode: SyntaxNode,
  out: CaptureMatch[],
): void {
  const rawType = parseJsDocType(docComment);
  const spelling = rawType === null ? null : jsDocFieldTypeSpelling(rawType);
  if (spelling === null) return;
  out.push({
    '@type-binding.name': syntheticCapture('@type-binding.name', nameNode, nameNode.text),
    '@type-binding.type': syntheticCapture('@type-binding.type', nameNode, spelling),
    // `class-field`, not `annotation`: this is the JS provider's own
    // marker for a binding that must be HOISTED to the enclosing Class
    // scope, which is where `typeOfMemberOnClass` reads a field's type.
    // `jsBindingScopeFor` does that walk; `interpretJsTypeBinding` then
    // remaps the tag to `annotation` so the source strength is the same
    // as TypeScript's `repo: Repo<User>`. Measured: with `annotation`
    // the binding lands on the innermost scope and the field never
    // types — the same shape `synthesizeConstructorFieldBindings` needs
    // for `this.p = new Outer()`.
    '@type-binding.class-field': syntheticCapture('@type-binding.class-field', nameNode, '1'),
  });
}

/**
 * Walk the AST and synthesize `@type-binding.*` captures from JSDoc
 * comments immediately preceding function declarations / expressions and class
 * field definitions.
 *
 * Only `/** … *​/` block comments are scanned. Line comments (`//`) are
 * intentionally excluded — JSDoc lives in block comments.
 *
 * Emits:
 *   - `@type-binding.parameter` for each `@param {T} n` tag.
 *   - `@type-binding.return` for `@returns {T}` / `@return {T}`.
 *   - `@type-binding.annotation` for `@type {T}` on `let`/`const`/`var`
 *     declarations — covers the common `/** @type {User} *​/ const u = …`
 *     pattern (ECMA-262 §14.3.1/§14.3.2 variable declarations).
 *   - `@type-binding.class-field` for `@type {T}` on a `field_definition`
 *     (#2833) — see {@link emitJsDocFieldBinding}.
 *
 * The binding is anchored on the function node so `tsBindingScopeFor`
 * can hoist method return-type bindings to Module scope (matching the
 * TypeScript path where `hoistTypeBindingsToModule: true`).
 *
 * `field_definition` is a node kind of THIS walk rather than a pass of its own,
 * even though a field's anchor and name are the field itself while every other
 * branch keys off a function-like anchor. A separate pass would be a ninth
 * full-tree traversal of `emitJsScopeCaptures`, and measured on
 * `dist/core/ingestion/workers/parse-worker.js` (2.4k lines, 17.3k nodes) one
 * `namedChildren` walk costs 14.3 ms against 7.5 ms to PARSE the whole file —
 * `node.namedChildren` materializes a fresh array of node wrappers across the
 * N-API boundary at every node. The two node kinds share this walk's preceding-
 * comment search and nothing else, so the branch below returns as soon as it
 * has emitted.
 */
interface JsParamSlot {
  readonly node: SyntaxNode;
  readonly plainName?: string;
  readonly fields: readonly DestructuredParamField[];
  readonly defaultValue: SyntaxNode | null;
}

const DOC_FUNCTION_VALUES = new Set([
  'arrow_function',
  'function_expression',
  'generator_function',
]);

function extractJsParamSlot(node: SyntaxNode): JsParamSlot {
  const pattern = node.childForFieldName('left') ?? node;
  return {
    node,
    plainName: pattern.type === 'identifier' ? canonicalTypeScriptName(pattern.text) : undefined,
    fields: collectObjectPatternFields(pattern),
    defaultValue: node.childForFieldName('right'),
  };
}

function collectJsParamSlots(fn: SyntaxNode): JsParamSlot[] {
  const single = fn.childForFieldName('parameter');
  if (single) return [extractJsParamSlot(single)];
  return (fn.childForFieldName('parameters')?.namedChildren ?? [])
    .filter((node): node is SyntaxNode => node !== null && !node.isExtra)
    .map(extractJsParamSlot);
}

const PROPERTY_TAG_ROOTS = new Set(['Object', 'object']);

/**
 * TypeScript groups dotted property tags under a documented object parameter. An
 * `Object[]` root is an array of records, not a record: tsc types the formal as
 * `{ item: Second }[]`, so a destructured object pattern finds no `item` on it
 * ("Property 'item' does not exist on type '{ item: Second; }[]'") and the group
 * binds nothing. Only `Object` and `object` therefore own property tags here, while
 * `paramTagsByFormalIndex` still keeps the dotted tags of an `Object[]` root out
 * of the tag list, as the compiler does.
 */
function ownsPropertyTags({ type: spelling }: JsDocMember): boolean {
  return PROPERTY_TAG_ROOTS.has(spelling);
}

function documentedPaths(entries: readonly JsDocParam[]): readonly JsDocMember[] {
  const first = entries[0];
  const root = { ...first, path: [] };
  if (first.path.length || !ownsPropertyTags(first)) {
    if (first.type.startsWith('{')) return parseJsDocInlineRecord(first.type) ?? [];
    return [root];
  }
  // TypeScript consumes a dotted tag as a property only under a documented object.
  const objects = new Set(['']);
  const members: JsDocMember[] = [];
  for (const entry of entries.slice(1)) {
    if (!objects.has(entry.path.slice(0, -1).join('.'))) continue;
    if (ownsPropertyTags(entry)) objects.add(entry.path.join('.'));
    members.push(entry);
  }
  return members;
}

function bindJsDocField(
  field: DestructuredParamField,
  members: readonly JsDocMember[],
  slot: JsParamSlot,
  emit: EmitParamField,
): void {
  for (const member of members) {
    if (!member.path.every((part, i) => field.path[i] === part)) continue;
    const consumed = member.path.length;
    const defaulted =
      consumed === 0
        ? providesObjectDefault(slot.defaultValue)
        : providesObjectDefault(field.defaults[consumed - 1]);
    const leaf = consumed === field.path.length;
    if (member.optional && !defaulted && !leaf) return;
    const spelling = member.optional ? member.type + ' | undefined' : member.type;
    const type = normalizeDestructureParamType(spelling, defaulted, leaf);
    if (type) {
      emit(field, { name: type, consumed, anchor: slot.node });
      return;
    }
  }
}

/** `Object`, `object` and arrays of them: the types under which TypeScript nests dotted tags. */
const OBJECT_TAG_TYPE_RE = /^(?:Object|object)(?:\s*\[\s*\])*$/;

function parentTagName(param: JsDocParam): string | undefined {
  return param.path.length ? [param.name, ...param.path.slice(0, -1)].join('.') : undefined;
}

/**
 * The `@param` tags of one function as TypeScript lists them
 * (`getJSDocParameterTagsWorker`, utilitiesPublic.ts). A destructured formal
 * takes the tag at ITS OWN INDEX in this list, whatever that tag is called; a
 * formal named by an identifier takes the tags with its name instead.
 *
 * A dotted tag (`opts.a`) belongs to the tag above it only while that tag is an
 * `Object` / `Object[]` exactly one level up (`parseNestedTypeLiteral` in the
 * parser). Every other tag, a dotted one under a non-object type, a repeated
 * name, or a tag without a type, is an entry of its own.
 */
function paramTagsByFormalIndex(params: readonly JsDocParam[]): JsDocParam[][] {
  const tags: JsDocParam[][] = [];
  let open: string[] = []; // dotted names of the object tags that can still take a child
  for (const param of params) {
    const parent = parentTagName(param);
    const depth = parent === undefined ? -1 : open.indexOf(parent);
    if (depth >= 0) {
      tags.at(-1)?.push(param);
      open = open.slice(0, depth + 1);
    } else {
      tags.push([param]);
      open = [];
    }
    if (OBJECT_TAG_TYPE_RE.test(param.type)) open.push([param.name, ...param.path].join('.'));
  }
  return tags;
}

/** The tags a binding pattern takes by its index; they are not available to a formal named by an identifier. */
function tagsTakenByPatterns(
  slots: readonly JsParamSlot[],
  tagAtFormalIndex: readonly (readonly JsDocParam[])[],
): ReadonlySet<JsDocParam> {
  const taken = new Set<JsDocParam>();
  for (const [index, slot] of slots.entries()) {
    const tag = slot.plainName === undefined ? tagAtFormalIndex[index]?.[0] : undefined;
    if (tag) taken.add(tag);
  }
  return taken;
}

/** The first typed tag with this exact name, the way tsc picks the type of a formal named by an identifier. */
function directParamTag(
  params: readonly JsDocParam[],
  name: string,
  taken: ReadonlySet<JsDocParam>,
): JsDocParam | undefined {
  return params.find(
    (entry) => entry.name === name && !entry.path.length && entry.type && !taken.has(entry),
  );
}

/** A destructured formal binds its fields from the tag at its own index, when that tag has a type. */
function emitPatternSlotFromTag(
  group: readonly JsDocParam[] | undefined,
  slot: JsParamSlot,
  documented: Set<number>,
  emit: EmitParamField,
): void {
  if (!group?.[0].type || !slot.fields.length) return;
  // A documented parameter takes no default as evidence for ANY of its fields, tagged or not. tsc
  // types the pattern from the tag only (`{ address: Second }` for `@param {Object} opts` plus
  // `opts.address`), reports TS2339 "Property 'other' does not exist on type '{ address: Second; }'"
  // for the sibling `other = new Other()`, and leaves it `any`; an undocumented one is `Other`.
  documented.add(slot.node.id);
  if (group[0].optional && !slot.defaultValue) return;
  const members = documentedPaths(group);
  for (const field of slot.fields) bindJsDocField(field, members, slot, emit);
}

/** A formal named by an identifier, typed from its tag; the array hook keeps the lexical ownership of `Array`. */
function emitJsDocDirectParam(
  name: string,
  type: string,
  anchor: SyntaxNode,
  out: CaptureMatch[],
  typeCaptures: TypeCaptures,
): void {
  out.push({
    '@type-binding.name': syntheticCapture('@type-binding.name', anchor, name),
    ...typeCaptures(anchor, type),
    '@type-binding.parameter': syntheticCapture('@type-binding.parameter', anchor, '1'),
  });
}

function emitJsDocParamsForFunction(
  params: readonly JsDocParam[],
  fn: SyntaxNode | null,
  out: CaptureMatch[],
  documented: Set<number>,
  emit: EmitParamField,
  typeCaptures: TypeCaptures,
): void {
  if (!params.length || !fn) return;
  const tagAtFormalIndex = paramTagsByFormalIndex(params);
  const slots = collectJsParamSlots(fn);
  const taken = tagsTakenByPatterns(slots, tagAtFormalIndex);
  for (const [index, slot] of slots.entries()) {
    if (slot.plainName !== undefined) {
      const tag = directParamTag(params, slot.plainName, taken);
      if (tag && !tag.type.startsWith('{'))
        emitJsDocDirectParam(slot.plainName, tag.type, fn, out, typeCaptures);
      continue;
    }
    emitPatternSlotFromTag(tagAtFormalIndex[index], slot, documented, emit);
  }
}

const DOC_VARIABLE_DECLARATIONS = new Set(['lexical_declaration', 'variable_declaration']);
const DOC_DECLARATIONS = [
  'function_declaration',
  'generator_function_declaration',
  'method_definition',
  'field_definition',
  ...DOC_VARIABLE_DECLARATIONS,
];

function precedingJsDoc(node: SyntaxNode): string | undefined {
  for (
    let sibling = node.previousNamedSibling;
    sibling?.type === 'comment';
    sibling = sibling.previousNamedSibling
  ) {
    if (sibling.text.startsWith('/**')) return sibling.text;
  }
  // An exported declaration can also be documented before the export keyword.
  return node.parent?.type === 'export_statement' ? precedingJsDoc(node.parent) : undefined;
}

function documentedFunction(node: SyntaxNode): SyntaxNode | null {
  if (!DOC_VARIABLE_DECLARATIONS.has(node.type)) return node;
  const value = node.namedChild(0)?.childForFieldName('value');
  return value && DOC_FUNCTION_VALUES.has(value.type) ? value : null;
}

function documentedReturnName(node: SyntaxNode): string | undefined {
  if (DOC_VARIABLE_DECLARATIONS.has(node.type)) {
    const name = node.namedChild(0)?.childForFieldName('name');
    return name?.type === 'identifier' ? name.text : undefined;
  }
  const name = node.childForFieldName('name');
  if (node.type === 'method_definition' && name?.type !== 'property_identifier') return undefined;
  return name?.text;
}

type TypeCaptures = ReturnType<typeof jsDocArrayTypeCaptures>;

function emitJsDocVariableTypes(
  node: SyntaxNode,
  text: string,
  out: CaptureMatch[],
  typeCaptures: TypeCaptures,
): void {
  if (!DOC_VARIABLE_DECLARATIONS.has(node.type)) return;
  const type = parseJsDocType(text);
  if (!type) return;
  for (const declaration of node.namedChildren) {
    if (declaration?.type !== 'variable_declarator') continue;
    const name = declaration.childForFieldName('name');
    if (name?.type === 'identifier')
      out.push({
        '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
        ...typeCaptures(name, type),
        '@type-binding.annotation': syntheticCapture('@type-binding.annotation', name, '1'),
      });
  }
}

function synthesizeJsDocBindings(
  root: SyntaxNode,
  out: CaptureMatch[],
  emit: EmitParamField,
): Set<number> {
  const documented = new Set<number>();
  const typeCaptures = jsDocArrayTypeCaptures(out);
  for (const node of root.descendantsOfType(DOC_DECLARATIONS)) {
    const text = precedingJsDoc(node);
    if (!text) continue;
    if (node.type === 'field_definition') {
      const field = jsDocBindableFieldName(node);
      if (field) emitJsDocFieldBinding(text, field, out);
      continue;
    }
    emitJsDocParamsForFunction(
      parseJsDocParams(text),
      documentedFunction(node),
      out,
      documented,
      emit,
      typeCaptures,
    );
    const returnType = parseJsDocReturn(text);
    const name = returnType && documentedReturnName(node);
    if (name && returnType)
      out.push({
        '@type-binding.name': syntheticCapture('@type-binding.name', node, name),
        ...typeCaptures(node, returnType),
        '@type-binding.return': syntheticCapture('@type-binding.return', node, '1'),
      });
    emitJsDocVariableTypes(node, text, out, typeCaptures);
  }
  return documented;
}

// ─── Destructuring / for-of / instanceof (shared with TS captures) ───────

function synthesizeDestructuringBindings(root: SyntaxNode, out: CaptureMatch[]): void {
  const stack: SyntaxNode[] = [root];
  for (;;) {
    const node = stack.pop();
    if (node === undefined) break;
    for (const child of node.namedChildren) {
      if (child !== null) stack.push(child);
    }
    if (node.type !== 'variable_declarator') continue;
    const nameNode = node.childForFieldName('name');
    const valueNode = node.childForFieldName('value');
    if (nameNode === null || valueNode === null) continue;
    if (nameNode.type !== 'object_pattern') continue;
    if (valueNode.type !== 'identifier') continue;
    const rhsName = valueNode.text;
    for (const fieldNode of nameNode.namedChildren) {
      if (fieldNode === null) continue;
      if (fieldNode.type === 'shorthand_property_identifier_pattern') {
        const localName = fieldNode.text;
        out.push({
          '@type-binding.name': syntheticCapture('@type-binding.name', fieldNode, localName),
          '@type-binding.type': syntheticCapture(
            '@type-binding.type',
            fieldNode,
            `${rhsName}.${localName}`,
          ),
          '@type-binding.destructured': syntheticCapture(
            '@type-binding.destructured',
            fieldNode,
            fieldNode.text,
          ),
        });
      } else if (fieldNode.type === 'pair_pattern') {
        const key = fieldNode.childForFieldName('key');
        const value = fieldNode.childForFieldName('value');
        if (key === null || value === null || value.type !== 'identifier') continue;
        const fieldName = key.text;
        const localName = value.text;
        out.push({
          '@type-binding.name': syntheticCapture('@type-binding.name', value, localName),
          '@type-binding.type': syntheticCapture(
            '@type-binding.type',
            fieldNode,
            `${rhsName}.${fieldName}`,
          ),
          '@type-binding.destructured': syntheticCapture(
            '@type-binding.destructured',
            fieldNode,
            fieldNode.text,
          ),
        });
      }
    }
  }
}

// ─── Constructor field type bindings ─────────────────────────────────────

/**
 * Synthesize class-scope type bindings from `this.X = new Y()` assignments
 * inside constructor method bodies.  Covers the traditional ES5+ OOP pattern:
 *
 *   class User {
 *     constructor() {
 *       /** @type {Address} *\/
 *       this.address = new Address();
 *     }
 *   }
 *
 * The emitted `@type-binding.class-field` is hoisted to the Class scope by
 * `tsBindingScopeFor` so that compound-receiver resolution can look up
 * `User.address → Address` when resolving `user.address.save()`.
 *
 * Type source priority:
 *   1. JSDoc `@type {T}` comment immediately preceding the statement
 *   2. `new Y()` constructor inference
 */
function synthesizeConstructorFieldBindings(root: SyntaxNode, out: CaptureMatch[]): void {
  const typeCaptures = jsDocArrayTypeCaptures(out);
  const stack: SyntaxNode[] = [root];
  for (;;) {
    const node = stack.pop();
    if (node === undefined) break;
    for (const child of node.namedChildren) {
      if (child !== null) stack.push(child);
    }
    // Only process constructor method definitions
    if (node.type !== 'method_definition') continue;
    // …and only a CLASS's. An object literal's members are `method_definition`
    // too, so `{ constructor() { this.p = new Alien(); } }` reached here and
    // typed a field on whatever class the hoist walked up to — an object
    // literal's `this` is the literal, never that class's instance (#2807).
    // TypeScript's sibling pattern carries the same constraint in its query
    // nesting; the two must not read one source differently.
    if (node.parent?.type !== 'class_body') continue;
    const nameNode = node.childForFieldName('name');
    if (nameNode?.text !== 'constructor') continue;
    // `static constructor() {}` is legal JavaScript — the reserved-name rule
    // applies to instance methods only — and its `this` is the CLASS object, so
    // `this.p = new Alien()` there writes a static property and must not type
    // the instance field `p`. TypeScript's sibling guard (`isStaticMethodThis`)
    // already drops this shape; without the same test here `.js` and `.ts` read
    // one source differently. `hasKeyword` skips the `name` field, so a method
    // named `static` cannot false-positive.
    if (hasKeyword(node, 'static')) continue;

    const body = node.childForFieldName('body');
    if (body === null) continue;

    for (const stmt of body.namedChildren) {
      if (stmt === null || stmt.type !== 'expression_statement') continue;
      const expr = stmt.namedChild(0);
      if (expr === null || expr.type !== 'assignment_expression') continue;

      const left = expr.childForFieldName('left');
      const right = expr.childForFieldName('right');
      if (left === null || right === null) continue;
      if (left.type !== 'member_expression') continue;

      const obj = left.childForFieldName('object');
      const prop = left.childForFieldName('property');
      if (obj === null || prop === null) continue;
      if (obj.text !== 'this' || prop.type !== 'property_identifier') continue;

      const fieldName = prop.text;

      // Prefer JSDoc @type annotation on the preceding sibling comment.
      let typeName: string | null = null;
      const prevSib: SyntaxNode | null = stmt.previousNamedSibling;
      if (prevSib !== null && prevSib.type === 'comment') {
        const m = /@type\s*\{([^}]+)\}/.exec(prevSib.text);
        if (m?.[1]) typeName = m[1].trim();
      }
      // Fall back to constructor inference from `new Y()`.
      if (typeName === null && right.type === 'new_expression') {
        const ctor = right.childForFieldName('constructor');
        if (ctor !== null && ctor.type === 'identifier') typeName = ctor.text;
      }
      if (typeName === null) continue;

      out.push({
        '@type-binding.name': syntheticCapture('@type-binding.name', prop, fieldName),
        ...typeCaptures(prop, typeName),
        // Anchor: positioned inside the constructor body so tsBindingScopeFor
        // can walk up from the Function (constructor) scope to the Class scope.
        '@type-binding.class-field': syntheticCapture('@type-binding.class-field', stmt, '1'),
      });
    }
  }
}

// ─── Inheritance references (EXTENDS and IMPLEMENTS) ──────────────────────

/** Match the full base spelling so `ns.Base<T>` cannot annotate a different `Base`. */
function es6HeritageBaseSpelling(node: SyntaxNode): string {
  if (node.type !== 'member_expression') return node.text;
  const obj = node.childForFieldName('object');
  const prop = node.childForFieldName('property');
  return obj !== null && prop !== null ? `${es6HeritageBaseSpelling(obj)}.${prop.text}` : node.text;
}

function matchingJsDocTypeArguments(
  entries: readonly JsDocHeritageEntry[],
  baseSpelling: string,
): string {
  for (const entry of entries) {
    if (entry.heritageKind === 'EXTENDS' && entry.emitName === baseSpelling) {
      return entry.typeArguments;
    }
  }
  return '';
}

function emitJsDocImplements(
  node: SyntaxNode,
  entries: readonly JsDocHeritageEntry[],
  out: CaptureMatch[],
): void {
  const nameAnchor = node.childForFieldName('name') ?? anonymousDefaultClassKeyword(node) ?? node;
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.heritageKind !== 'IMPLEMENTS' || seen.has(entry.emitName)) continue;
    seen.add(entry.emitName);
    out.push({
      '@reference.inherits': nodeToCapture('@reference.inherits', node),
      // Matches emitTsInheritanceBase so qualified bases resolve via namespace imports.
      '@reference.name': syntheticCapture('@reference.name', nameAnchor, entry.emitName),
      ...(entry.emitName.includes('.') && {
        '@reference.qualified-name': syntheticCapture(
          '@reference.qualified-name',
          nameAnchor,
          entry.emitName,
        ),
      }),
      '@reference.heritage-kind': syntheticCapture('@reference.heritage-kind', node, 'IMPLEMENTS'),
      '@reference.type-arguments': syntheticCapture(
        '@reference.type-arguments',
        node,
        entry.typeArguments,
      ),
      '@reference.lookup-purpose': syntheticCapture('@reference.lookup-purpose', node, 'type'),
    });
  }
}

function emitClassHeritageReferences(
  node: SyntaxNode,
  entries: readonly JsDocHeritageEntry[],
  out: CaptureMatch[],
): void {
  const heritage = node.namedChildren.find((child) => child?.type === 'class_heritage') ?? null;
  if (heritage === null) return;
  // Emit for `(identifier)` and `(member_expression)` bases — matching the
  // legacy heritage shape descriptor (`call_expression` HOC bases excluded).
  for (const base of heritage.namedChildren) {
    if (base === null) continue;
    const nameNode = terminalJsHeritageNameNode(base);
    if (nameNode === null) continue;
    let typeArgs = '';
    if (entries.length > 0) {
      const spelling = es6HeritageBaseSpelling(base);
      typeArgs = matchingJsDocTypeArguments(entries, spelling);
    }
    out.push({
      '@reference.inherits': nodeToCapture('@reference.inherits', base),
      '@reference.name': nodeToCapture('@reference.name', nameNode),
      ...(typeArgs !== '' && {
        '@reference.type-arguments': syntheticCapture('@reference.type-arguments', base, typeArgs),
      }),
    });
  }
}

/**
 * Emit inheritance references for class declarations and anonymous default
 * exports. The JavaScript `extends` clause supplies the single EXTENDS base.
 * A matching JSDoc `@extends` or `@augments` can supply its type arguments.
 * Each distinct JSDoc `@implements` target supplies an IMPLEMENTS reference.
 * Call-expression bases such as `extends withFoo(Bar)` stay on the ordinary
 * call-resolution path (#1943, #1951).
 */
function synthesizeJsInheritanceReferences(root: SyntaxNode, out: CaptureMatch[]): void {
  const stack: SyntaxNode[] = [root];
  for (;;) {
    const node = stack.pop();
    if (node === undefined) break;
    for (const child of node.namedChildren) {
      if (child !== null) stack.push(child);
    }

    const kind = node.type;
    if (kind !== 'class_declaration' && (kind !== 'class' || !anonymousDefaultClassKeyword(node)))
      continue;

    const docComment = precedingJsDoc(node);
    const entries = docComment ? parseJsDocHeritage(docComment) : [];
    emitClassHeritageReferences(node, entries, out);

    if (entries.length > 0) emitJsDocImplements(node, entries, out);
  }
}

/** Resolve a JavaScript heritage base node to its bare simple-identifier node.
 *  `Base` (identifier) → `Base`, `ns.Base` / `a.b.Base` (member_expression) →
 *  the trailing `property_identifier` `Base`. Mirrors the TypeScript
 *  `terminalTsTypeNameNode` member_expression arm. Returns null for any other
 *  shape (e.g. `call_expression` HOC bases), which is then skipped — keeping
 *  parity with the legacy `javascriptHeritageShapes` descriptor and
 *  `normalizeSupertypeName`'s reduction of each shape. */
function terminalJsHeritageNameNode(node: SyntaxNode): SyntaxNode | null {
  switch (node.type) {
    case 'identifier':
    // `extends ns.Base` parses as a member_expression whose tail is a
    // `property_identifier` (not an identifier) — treat it as a leaf name.
    case 'property_identifier':
      return node;
    case 'member_expression': {
      // Qualified `ns.Base` / `a.b.Base` → tail identifier `Base`.
      const tail = node.lastNamedChild;
      return tail === null ? null : terminalJsHeritageNameNode(tail);
    }
    default:
      return null;
  }
}

// ─── Main emitter ──────────────────────────────────────────────────────────

export function emitJsScopeCaptures(
  sourceText: string,
  filePath: string,
  cachedTree?: unknown,
  sourceMeta?: { scriptLanguage?: string; parseContext?: string },
  isElementIndex?: ElementIndexEvidence,
): readonly CaptureMatch[] {
  const grammarPath = sourceMeta?.scriptLanguage === 'jsx' ? `${filePath}.jsx` : filePath;
  let tree = cachedTree as ReturnType<ReturnType<typeof getJsParser>['parse']> | undefined;
  if (tree !== undefined && !jsCachedTreeMatchesGrammar(tree)) {
    tree = undefined;
  }
  if (tree === undefined) {
    tree = parseSourceSafe(getJsParser(grammarPath), sourceText, undefined, {
      bufferSize: getTreeSitterBufferSize(sourceText),
    });
  }

  setTreeParseContext(tree, sourceMeta?.parseContext);
  recordCommonJsModuleKind(tree.rootNode, filePath);

  const rawMatches = getJsScopeQuery(grammarPath).matches(tree.rootNode);
  // Export evidence, read once per file (see `ts-js-export-marker.ts`).
  const exportEvidence = collectEsmExportEvidence(
    tree.rootNode,
    filePath,
    sourceText,
    fixedNodeModuleFormat(filePath),
  );
  const out: CaptureMatch[] = [];
  const propertyLoops = new Map<number, PropertyLoopContext | null>();
  const previousStatements = new Map<number, SyntaxNode | null>();
  const definiteBodies = new Map<number, boolean>();

  for (const m of rawMatches) {
    const grouped: Record<string, Capture> = {};
    // Parallel tag -> captured SyntaxNode map. The query hands us each matched
    // node as c.node, so anchors resolve by walking up from the captured node
    // (findSelfOrAncestorOfType[s]) instead of re-deriving them with
    // findNodeAtRange(tree.rootNode, ...) per match — the O(matches x N)
    // root-walk fixed for go #1915 / python #1918 / csharp, mirrored here
    // (mirrors typescript/captures.ts groupedNodes).
    const groupedNodes: Record<string, SyntaxNode> = {};
    for (const c of m.captures) {
      const tag = '@' + c.name;
      grouped[tag] = nodeToCapture(tag, c.node);
      groupedNodes[tag] = c.node;
    }
    const literalKey = groupedNodes['@literal.key'];
    if (literalKey) {
      const key = methodPropertyName(literalKey, filePath);
      if (key === undefined) continue;
      const tag = grouped['@declaration.name'] ? '@declaration.name' : '@reference.name';
      grouped[tag] = { ...grouped[tag], text: key };
      delete grouped['@literal.key'];
      if (tag === '@declaration.name' && key.includes('.')) {
        grouped['@declaration.literal-member-name'] = syntheticCapture(
          '@declaration.literal-member-name',
          literalKey,
          key,
        );
      }
    }
    if (
      closureFieldInitializer(groupedNodes['@declaration.property']) ||
      !synthesizeTsJsClassIdentity(grouped, groupedNodes)
    )
      continue;
    if (Object.keys(grouped).length === 0) continue;

    // Decompose ESM import_statement / re-export export_statement.
    if (grouped['@import.statement'] !== undefined) {
      const stmtCapture = grouped['@import.statement'];
      const stmtNode =
        findSelfOrAncestorOfTypes(groupedNodes['@import.statement'], [
          'import_statement',
          'export_statement',
        ]) ??
        findNodeAtRange(tree.rootNode, stmtCapture.range, 'import_statement') ??
        findNodeAtRange(tree.rootNode, stmtCapture.range, 'export_statement');
      if (stmtNode !== null) {
        const decomposed = splitImportStatement(stmtNode, exportEvidence);
        for (const d of decomposed) out.push(d);
      }
      continue;
    }

    // Decompose dynamic import() calls.
    if (grouped['@import.dynamic'] !== undefined) {
      const dynCapture = grouped['@import.dynamic'];
      const callNode =
        findSelfOrAncestorOfType(groupedNodes['@import.dynamic'], 'call_expression') ??
        findNodeAtRange(tree.rootNode, dynCapture.range, 'call_expression');
      if (callNode !== null) {
        const decomposed = splitImportStatement(callNode);
        for (const d of decomposed) out.push(d);
      }
      continue;
    }

    // Filter @reference.read.member false-positives.
    // See the matching filter in typescript/captures.ts: a `statement_block`
    // that IS a function body duplicates the enclosing Function scope, and
    // keeping it puts a redundant level inside every function for every
    // scope-chain walk to step through (~6% of analyze wall time, measured).
    if (grouped['@scope.block'] !== undefined) {
      const blockNode = groupedNodes['@scope.block'];
      const parentType = blockNode?.parent?.type;
      if (parentType !== undefined && JS_FUNCTION_BODY_OWNER_TYPES.has(parentType)) continue;
      if (blockNode === undefined || !blockDeclaresBinding(blockNode)) continue;
    }

    if (grouped['@reference.read.member'] !== undefined) {
      const anchor = grouped['@reference.read.member'];
      const memberNode =
        findSelfOrAncestorOfType(groupedNodes['@reference.read.member'], 'member_expression') ??
        findNodeAtRange(tree.rootNode, anchor.range, 'member_expression');
      if (memberNode === null || !shouldEmitReadMember(memberNode)) {
        continue;
      }
    }

    // A `static` class field is a member of the class object, not of instances,
    // so `static p = new Wrong()` must not retype the `p = new Right()` beside
    // it — the two land on one Class scope and the later match wins the `>=`
    // tie-break. Shared with TypeScript (`isStaticClassFieldBinding`), which is
    // where the reasoning and the grammar evidence live; the two languages read
    // the same source and must not read it differently. JavaScript has no type
    // annotations, so `field_definition` initializers are the only class-field
    // type binding its query emits and `@type-binding.constructor` is the only
    // anchor that can carry the modifier.
    if (
      isStaticClassFieldBinding(
        groupedNodes['@type-binding.constructor'],
        JS_CLASS_FIELD_DEFINITION_TYPES,
      )
    ) {
      continue;
    }

    // #1876: drop @declaration.function for array higher-order-method
    // callbacks (`const x = arr.map(a => …)`). The HOC-wrapped-arrow
    // pattern matches them, but the binding holds a value, not a callable.
    // The binding keeps its separate @declaration.const / .variable match,
    // and the arrow's own @scope.function match (a different pattern) is
    // untouched, so inner-call attribution falls through to the enclosing
    // scope instead of a phantom Function.
    const fnDeclAnchor = grouped['@declaration.function'];
    const unbound = groupedNodes['@callable.unbound'];
    if (unbound !== undefined) {
      grouped['@declaration.name'] = syntheticCapture(
        '@declaration.name',
        unbound,
        unboundCallableName(unbound)!,
      );
      if (unbound.childForFieldName('name') === null) {
        grouped['@declaration.binding-name'] = syntheticCapture(
          '@declaration.binding-name',
          unbound,
          '',
        );
      }
    }
    if (fnDeclAnchor !== undefined) {
      const arrowNode = findFunctionNode(
        tree.rootNode,
        fnDeclAnchor.range,
        groupedNodes['@declaration.function'],
      );
      if (unbound === undefined && arrowNode !== null && isArrayMethodCallbackArrow(arrowNode)) {
        continue;
      }
      if (arrowNode !== null && isBlockedDefaultExportHoc(arrowNode)) {
        continue;
      }
      // Pair-value built-in registrations (`{ timer: setTimeout(() => …) }`,
      // `{ later: promise.then(() => …) }`) bind handles/values, not
      // callables. See `isBlockedPairCallbackRegistration` for why this
      // gate lives emit-side rather than in the query predicates.
      if (arrowNode !== null && isBlockedPairCallbackRegistration(arrowNode)) {
        continue;
      }
      // #2723 — see the matching filter in `typescript/captures.ts`.
      if (arrowNode !== null && isShadowedCjsExportAssignment(arrowNode, tree.rootNode)) {
        continue;
      }
      // #2723 follow-up: the member-assignment rule matches ANY identifier
      // receiver so an `exports` alias can be recognised. A receiver that is
      // not the exports object declares nothing at module scope — drop it, or
      // every `obj.handler = fn` would bind `handler` as a module symbol.
      if (arrowNode !== null && isUnexportedMemberAssignmentValue(arrowNode, tree.rootNode)) {
        continue;
      }

      // A `this.X = fn` declares a module symbol ONLY at the top level of a
      // CommonJS file, where `this` is `module.exports`. Inside a function it
      // is an instance member (a Method with an owner, no module binding), and
      // in ESM top-level `this` is undefined and exports nothing.
      if (arrowNode !== null && isUndeclarableThisMemberValue(arrowNode, tree.rootNode)) {
        continue;
      }
    }

    if (fnDeclAnchor !== undefined) {
      const fnNode = findFunctionNode(
        tree.rootNode,
        fnDeclAnchor.range,
        groupedNodes['@declaration.function'],
      );
      if (fnNode !== null && isDefaultExportHocFunctionNode(fnNode)) {
        grouped['@declaration.name'] = syntheticCapture(
          '@declaration.name',
          fnNode,
          deriveDefaultExportHocName(filePath),
        );
        // The graph gives the exported wrapper a synthetic name. A named
        // callback's binding is scoped to that function expression.
        grouped['@declaration.is-exported'] = syntheticCapture(
          '@declaration.is-exported',
          fnNode,
          'true',
        );
        grouped['@declaration.is-default-export'] = syntheticCapture(
          '@declaration.is-default-export',
          fnNode,
          'true',
        );
        grouped['@declaration.named-exports'] = syntheticCapture(
          '@declaration.named-exports',
          fnNode,
          '[]',
        );
      }
    }

    // Synthesize arity metadata on function-like declarations.
    const declAnchor = pickFirstDefined(grouped, FUNCTION_DECL_TAGS);
    const declAnchorNode = pickFirstNode(groupedNodes, FUNCTION_DECL_TAGS);
    if (declAnchor !== undefined) {
      const fnNode = findFunctionNode(tree.rootNode, declAnchor.range, declAnchorNode);
      if (fnNode !== null) {
        const arity = computeTsArityMetadata(fnNode);
        if (arity.parameterCount !== undefined) {
          grouped['@declaration.parameter-count'] = syntheticCapture(
            '@declaration.parameter-count',
            fnNode,
            String(arity.parameterCount),
          );
        }
        if (arity.requiredParameterCount !== undefined) {
          grouped['@declaration.required-parameter-count'] = syntheticCapture(
            '@declaration.required-parameter-count',
            fnNode,
            String(arity.requiredParameterCount),
          );
        }
        if (arity.parameterTypes !== undefined) {
          grouped['@declaration.parameter-types'] = syntheticCapture(
            '@declaration.parameter-types',
            fnNode,
            JSON.stringify(arity.parameterTypes),
          );
        }
        if (grouped['@declaration.method']) {
          const doc = precedingJsDoc(fnNode);
          captureTsJsMethodReturn(fnNode, grouped, doc && parseJsDocReturn(doc));
        }
      }
    }

    // Synthesize @reference.arity on callsites. Skip JSX element anchors: a JSX
    // component used as a call argument (e.g. `render(<Foo .../>)`) is itself a
    // @reference.call.* anchor, and the ascent below would climb into the
    // enclosing call_expression and mis-attribute that call's arity to the
    // component. A JSX component reference has no call arity here — this restores
    // the pre-#1951 range-based behavior (no call_expression at the JSX range).
    // The guard lives at this call site, not inside findSelfOrAncestorOfTypes,
    // which is also used by the import-statement and function-scope ascents.
    const callAnchor = pickFirstDefined(grouped, CALL_TAGS);
    const callAnchorNode = pickFirstNode(groupedNodes, CALL_TAGS);
    const anchorIsJsxElement =
      callAnchorNode?.type === 'jsx_self_closing_element' ||
      callAnchorNode?.type === 'jsx_opening_element';
    if (
      callAnchor !== undefined &&
      grouped['@reference.arity'] === undefined &&
      !anchorIsJsxElement
    ) {
      const callNode =
        findSelfOrAncestorOfTypes(callAnchorNode, ['call_expression', 'new_expression']) ??
        findNodeAtRange(tree.rootNode, callAnchor.range, 'call_expression') ??
        findNodeAtRange(tree.rootNode, callAnchor.range, 'new_expression');
      if (callNode !== null) {
        const argList = callNode.childForFieldName('arguments');
        const args: SyntaxNode[] =
          argList === null
            ? []
            : argList.namedChildren.filter(
                (c): c is SyntaxNode => c !== null && c.type !== 'comment',
              );
        grouped['@reference.arity'] = syntheticCapture(
          '@reference.arity',
          callNode,
          String(args.length),
        );
        grouped['@reference.parameter-types'] = syntheticCapture(
          '@reference.parameter-types',
          callNode,
          JSON.stringify(args.map(inferArgType)),
        );
      }
    }

    // Structural receiver chain for a call whose receiver is itself an
    // expression, so resolution can type it by folding over structure
    // instead of re-parsing the receiver's source text. Self-gating: a
    // non-call match, an absent receiver, or a chain with no nameable base
    // all leave `grouped` untouched.
    synthesizeReceiverChainCapture(
      grouped,
      groupedNodes['@reference.receiver'],
      undefined,
      isElementIndex ?? jsSubscriptSelectsElement,
    );
    // Fresh allocations and receiver evidence must precede loop classification.
    capturePropertyOwner(
      grouped,
      groupedNodes,
      previousStatements,
      definiteBodies,
      propertyLoops,
      out,
    );
    // `@declaration.is-exported`: a verdict for every declaration the file's
    // export surface can decide (see `ts-js-export-marker.ts`); nothing where
    // it cannot, because absence is the honest answer there.
    addEsmExportMarkerCaptures(grouped, groupedNodes['@declaration.name'], exportEvidence);
    out.push(grouped);

    // Synthesize `this` receiver type-bindings on class member functions.
    const scopeFnAnchor = grouped['@scope.function'];
    if (scopeFnAnchor !== undefined) {
      const fnNode = findFunctionNode(
        tree.rootNode,
        scopeFnAnchor.range,
        groupedNodes['@scope.function'],
      );
      if (fnNode !== null) {
        captureDestructuredParamNames(fnNode, grouped);
        const synth = synthesizeTsReceiverBinding(fnNode);
        if (synth !== null) out.push(synth);
      }
    }
  }

  // Post-query synthesis passes.
  const namedTree = indexNamedTree(tree.rootNode);
  const localImports = synthesizeTsLocalImports(namedTree, filePath, out, undefined, cachedTree);
  synthesizeCjsModuleExports(tree.rootNode, filePath, out, localImports);
  const emitField = createParamFieldEmitter(out);
  const documented = synthesizeJsDocBindings(tree.rootNode, out, emitField);
  synthesizeJsDestructuredParamDefaults(tree.rootNode, documented, emitField);
  recordParamAccessGuards(tree.rootNode, filePath, out);
  synthesizeConstructorFieldBindings(tree.rootNode, out);
  synthesizeDestructuringBindings(tree.rootNode, out);
  synthesizeForOfMapTupleBindings(tree.rootNode, out);
  synthesizeJsInheritanceReferences(tree.rootNode, out);
  out.push(...synthesizeCallableFlowCaptures(namedTree, JS_CALLABLE_CAPTURE_OPTIONS));

  recordConditionalEsmExports(filePath, exportEvidence?.conditionalEsmExports, out);
  return out;
}
