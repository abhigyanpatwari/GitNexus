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
 *      and `@returns {T}` tags. Parameters use their own formal slots and
 *      returns use the documented declaration. A class field's `@type {T}`
 *      tag emits `@type-binding.class-field` on its name (#2833).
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
  recordReceiverGuards,
  recordIndexedInvocationFacts,
  recordConditionalEsmExports,
  recordReturnedCallables,
  recordAwaitedValue,
} from '../typescript/module-kind.js';
import {
  captureFactoryReturn,
  captureResultCall,
  type ReturnedCallables,
} from '../typescript/returned-callables.js';
import {
  makeScopeId,
  type Capture,
  type CaptureMatch,
  type Range,
  type TypeParameter,
} from 'gitnexus-shared';
import { classNameAnchor } from '../../class-extractors/configs/typescript-javascript.js';
import { javascriptMethodConfig } from '../../method-extractors/configs/typescript-javascript.js';
import {
  declarationParameterTypes,
  memoizeDeclarationFact,
} from '../../method-extractors/declaration-facts.js';
import { synthesizeTsJsClassIdentity } from '../typescript/class-identity.js';
import {
  findNodeAtRange,
  nodeToCapture,
  outerParenthesizedExpression,
  sourceRangeKey,
  syntheticCapture,
  type SyntaxNode,
} from '../../utils/ast-helpers.js';
import { collectEsmExportEvidence, addEsmExportMarkerCaptures } from '../../ts-js-export-marker.js';
import { splitImportStatement } from '../typescript/import-decomposer.js';
import { callRangeKey, tsJsCallArguments } from '../typescript/argument-evidence.js';
import { jsCachedTreeMatchesGrammar } from './grammar.js';
import { isArrayElementIndex } from '../../utils/ecmascript-literals.js';
import { getJsParser, getJsScopeQuery } from './query.js';
import { validResourceDeclaration } from '../typescript/resource-declarations.js';
import { computeTsArityMetadata } from '../typescript/arity-metadata.js';
import {
  closureFieldInitializer,
  hasMethodModifier,
  initializerParent,
} from '../typescript/callable-fields.js';
import { synthesizeTsReceiverBinding } from '../typescript/receiver-binding.js';
import { recoverJsTsSyntax } from '../typescript/syntax-recovery.js';
import {
  newExprConstructorName,
  collectObjectPatternFields,
  createParamFieldEmitter,
  emitDestructuredParams,
  arrayParameterPattern,
  emitJsDocTupleParams,
  captureDestructuredParamNames,
  recordParamAccessGuards,
  providesObjectDefault,
  type EmitParamField,
  type PreviousStatement,
  normalizeDestructureParamType,
  synthesizeJsDestructuredParamDefaults,
  type DestructuredParamField,
} from '../typescript/param-destructuring.js';
import {
  JS_IDENT_PART,
  canonicalTypeScriptName,
  SIMPLE_IDENT_RE,
  qualifiedHeritageName,
  isSymbolShadowed,
  isValueIdentifier,
  methodPropertyName,
  numericLiteralValue,
} from '../typescript/identifiers.js';
import { declaredSymbolKey } from '../typescript/index-values.js';
import {
  documentationNode,
  isDocFunctionDeclaration,
  extractBalancedBraces,
  skipQuotedLiteral,
  jsDocArrayTypeCaptures,
  jsDocImportNames,
  INLINE_PARAM_IMPORT,
  jsDocInlineImport,
  jsDocTagText,
  joinJsDocLines,
  jsDocTemplateBound,
  templateParameters,
  jsDocTypeShadows,
} from './jsdoc-arrays.js';
import {
  localCallback,
  localDocType,
  type DocTypes,
  type InlineRecordMember,
} from './jsdoc-typedefs.js';
import { parseJsUnionArms, stripOuterBalancedParens } from './union-receiver.js';
import { createInvocationGuard, mayClearReceiver } from '../typescript/index-operand.js';
import type { IndexedInvocations } from '../typescript/indexed-invocations.js';
import { captureIteration } from '../typescript/iteration.js';
import { callableFlowName, unboundCallableName } from '../typescript/unbound-callables.js';
import { isArrayMethodCallbackArrow } from '../typescript/array-callback.js';
import {
  findSelfOrAncestorOfType,
  findSelfOrAncestorOfTypes,
  isStaticClassFieldBinding,
  synthesizeForOfMapTupleBindings,
  captureDestructuredAliases,
  capturePropertyOwner,
  previousPropertyStatement,
  recordPropertyGuard,
  captureTsJsMethodReturn,
  recordTsJsMethodAccess,
  captureTsJsArguments,
  mayCopyMutator,
  captureTsJsReceiver,
  classifyMemberAccess,
  tsJsCallableParameters,
  tsJsParameterBinding,
  tsJsCallableReference,
  callableAssignment,
  scopedCallableOptions,
  dropRebindingFacts,
  tsJsScopeCapture,
} from '../typescript/captures.js';
import { qualifiedTypeHead, reducesToContainedType } from '../typescript/interpret.js';

import { JS_CLASS_FIELD_DEFINITION_TYPES } from './class-elements.js';
import { hasKeyword } from '../../field-extractors/configs/helpers.js';
import { synthesizeCjsModuleExports } from '../typescript/cjs-module-exports.js';
import { synthesizeTsLocalImports } from '../typescript/local-loaders.js';
import { recordProjection, type TypeProjections } from '../typescript/type-projections.js';
import { INTERSECTION_LIMIT } from '../typescript/projection-declarations.js';
import { applyCallableAliases, tsJsCallableAlternatives } from '../typescript/callable-aliases.js';
import {
  preservePromiseShadows,
  tsAwaitedType,
  type ReceiverFacts,
} from '../typescript/awaited.js';
import { singleReturnExpression } from '../typescript/default-factory.js';
import {
  fixedNodeModuleFormat,
  isShadowedCjsExportAssignment,
  isUnexportedMemberAssignmentValue,
  keepThisMemberDeclaration,
} from '../typescript/cjs-export-assignment.js';
import { getTreeSitterBufferSize } from '../../constants.js';
import { parseSourceSafe } from '../../../tree-sitter/safe-parse.js';
import { synthesizeCallableFlowCaptures } from '../../utils/callable-flow-captures.js';
import { jsxCallableSites } from '../typescript/jsx.js';
import { indexNamedTree } from '../../utils/named-tree.js';
import { captureNestedPrototypeMethod, capturePrototypeCalls } from './prototype-methods.js';
import type { PropertyLoopContext } from '../typescript/property-assignment-loop.js';
import { unwrapTransparentReceiver, type ElementIndexEvidence } from '../../utils/call-analysis.js';
import { synthesizeReceiverChainCapture } from '../../utils/receiver-chain-captures.js';
import { encodeReceiverChain } from '../../utils/receiver-chain-codec.js';

import {
  deriveDefaultExportHocName,
  isBlockedDefaultExportHoc,
  isBlockedPairCallbackRegistration,
  isComponentHelper,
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

// ECMAScript arrows inherit super() from the enclosing constructor.
// The TypeScript checker requires the call directly in the constructor.
const SUPER_CALL_BOUNDARIES = [
  ...FUNCTION_NODE_TYPES.filter((type) => type !== 'arrow_function'),
  'class_body',
];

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
    if (child?.type === 'using_declaration' && validResourceDeclaration(child)) return true;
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
  extractCallableReference: tsJsCallableReference,
  valueAlternatives: tsJsCallableAlternatives,
  functionName: callableFlowName,
  extractFunctionParameters: tsJsCallableParameters,
  extractParameterBinding: tsJsParameterBinding,
  functionNodeTypes: new Set<string>(FUNCTION_NODE_TYPES),
  ...jsxCallableSites,
  extractCallArguments: tsJsCallArguments,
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

function argumentCast(node: SyntaxNode) {
  const comment = jsDocTypeComment(node);
  return comment ? (parseJsDocType(comment) ?? '') : undefined;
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
  String.raw`^(?:\[\s*(${JSDOC_PARAM_DOTTED})\s*(?:=[^\]]*)?\]|(${JSDOC_PARAM_DOTTED}))(?=[\s{]|$)`,
  'u',
);
const RECORD_KEY_RE = new RegExp(String.raw`^(${JS_IDENT_PART})(\?)?\s*:`, 'u');

function paramPartStart(text: string, offset: number) {
  const spacing = /^[ \t]*(?:\r?\n[ \t]*\*?[ \t]*)?/u.exec(text.slice(offset));
  return offset + (spacing?.[0].length ?? 0);
}

/** A parameter tag accepts both `{Type} name` and `name {Type}`. */
function parseTypedParamTag(
  body: string,
  afterTag: number,
): { param: JsDocParam; end: number } | null {
  const leading = extractBalancedBraces(body, afterTag);
  const nameStart = paramPartStart(body, leading?.end ?? afterTag);
  const nameMatch = JSDOC_PARAM_PATH_RE.exec(body.slice(nameStart));
  if (nameMatch === null) return null;
  const extracted =
    leading ?? extractBalancedBraces(body, paramPartStart(body, nameStart + nameMatch[0].length));
  if (!extracted?.content) return null;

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
  const tagRe = /(?:^|[\s*])@(param|arg(?:ument)?|callback|overload|type)(?=[\s{]|$)/gu;
  // The comment terminator is a token boundary even without preceding whitespace.
  const body = text.endsWith('*/') ? text.slice(0, -2) : text;
  for (let m = tagRe.exec(body); m !== null; m = tagRe.exec(body)) {
    // A callback or overload owns its nested parameter tags. A preceding
    // function type also takes precedence over a later @param.
    if (m[1] === 'callback' || m[1] === 'overload' || m[1] === 'type') break;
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
  out: InlineRecordMember[],
  offset: number,
): number | null {
  const entry = readNextRecordEntry(inner, fromIndex);
  if (entry === null) return null;
  const end = scanRecordValueEnd(inner, entry.valueStart);
  if (end === null) return null;

  const valText = inner.slice(entry.valueStart, end).trim();
  const typeStart = offset + 1 + entry.valueStart;
  const nextPrefix = [...prefix, entry.key];
  if (valText.startsWith('{')) {
    out.push({
      path: nextPrefix,
      type: 'Object',
      optional: entry.optional,
      record: { start: typeStart, text: valText },
    });
    if (parseJsDocInlineRecord(valText, depth + 1, nextPrefix, out, typeStart) === null)
      return null;
  } else if (valText !== '') {
    out.push({ path: nextPrefix, type: valText, optional: entry.optional, typeStart });
  }
  return end + 1;
}

/** Parse `{ a: Foo, b: { c: Bar } }` inline JSDoc object-record fields. */
function parseJsDocInlineRecord(
  rawType: string,
  depth = 0,
  prefix: readonly string[] = [],
  out: InlineRecordMember[] = [],
  offset = 0,
): InlineRecordMember[] | null {
  if (depth >= MAX_JSDOC_RECORD_DEPTH) return out;
  const trimmed = rawType.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return null;

  const inner = trimmed.slice(1, -1);
  let i = 0;
  for (;;) {
    while (i < inner.length && /[\s,;]/.test(inner[i])) i++;
    if (i >= inner.length) break;
    const next = parseInlineRecordEntry(inner, i, depth, prefix, out, offset);
    if (next === null) return null;
    i = next;
  }
  return out;
}

// TS1223 rejects duplicate return and type tags. Avoid dispatching on
// whichever of two conflicting annotations happened to occur first.
function singleDocTag(text: string, pattern: RegExp) {
  const tag = pattern.exec(text);
  return tag && !pattern.test(text.slice(tag.index + tag[0].length)) ? tag : null;
}

/** Extract `@returns {Type}` or `@return {Type}` from a JSDoc comment. */
function parseJsDocReturn(text: string): string | null {
  const tag = singleDocTag(text, /(?:^|[\s*])@returns?(?=[\s{])/u);
  if (!tag) return null;
  const value = /^\s*\{([^}]+)\}/u.exec(text.slice(tag.index + tag[0].length));
  return value?.[1].trim() ?? null;
}

const JSDOC_TYPE_TAG = /(?:^|[\s*])@type(?=[\s{])/u;
const BARE_TYPE_NAME = String.raw`[ \t]+(${JS_IDENT_PART})(?=[ \t]*(?:\*\/|[\r\n]|$))`;
const TYPE_VALUE = new RegExp(String.raw`^(?:\s*\{([^}]+)\}|${BARE_TYPE_NAME})`, 'u');

/** For unbraced types, accept only a complete identifier. A union or path
 * cannot be shortened to a plausible but incorrect owner. */
function parseJsDocType(text: string, tag = singleDocTag(text, JSDOC_TYPE_TAG)): string | null {
  if (!tag) return null;
  const value = TYPE_VALUE.exec(text.slice(tag.index + tag[0].length));
  return (value?.[1] ?? value?.[2])?.trim() ?? null;
}

interface JsDocHeritageEntry {
  readonly heritageKind: 'EXTENDS' | 'IMPLEMENTS';
  /** Emitted as `@reference.name` (qualified `ns.Base` when present, matching TS). */
  readonly emitName: string;
  readonly typeArguments: string;
  readonly argumentStart?: number;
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
  // In @extends and @augments, a space before '<' starts a description
  // without braces and causes TS1005 inside braces.
  if (heritageKind === 'EXTENDS' && lt > fullPath.length) return null;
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
  const body = text.endsWith('*/') ? text.slice(0, -2) : text;
  const results: JsDocHeritageEntry[] = [];
  const tagRe = /@(extends|augments|implements)\b[ \t]+(?:\{([^}]*)\}|([^\r\n@{}]+))/g;
  let m: RegExpExecArray | null;
  while ((m = tagRe.exec(body)) !== null) {
    const heritageKind: 'EXTENDS' | 'IMPLEMENTS' = m[1] === 'implements' ? 'IMPLEMENTS' : 'EXTENDS';
    const entry =
      m[2] !== undefined
        ? parseSingleJsDocHeritageType(m[2], heritageKind)
        : parseUnbracedJsDocHeritage(m[3], heritageKind);
    if (entry?.typeArguments)
      results.push({ ...entry, argumentStart: m.index + m[0].indexOf('<') });
    else if (entry) results.push(entry);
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
 *     keeps them out of instance bindings. The synthesis pass runs outside
 *     the match loop, so it needs the same `isStaticClassFieldBinding` guard.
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
 * Each parameter uses its formal slot so range-keyed facts, including
 * shadowed Promise applications, stay distinct. Return types use the
 * documented declaration so `tsBindingScopeFor` can find its owner.
 *
 * This walk also visits `field_definition` nodes and anchors each field's
 * type on its name. A separate pass would add a ninth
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
    plainName: isValueIdentifier(pattern) ? canonicalTypeScriptName(pattern.text) : undefined,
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
  slots: readonly Pick<JsParamSlot, 'plainName'>[],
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
  out: CaptureMatch[],
): void {
  if (!group?.[0].type) return;
  const array = arrayParameterPattern(slot.node.childForFieldName('left') ?? slot.node);
  if (!array && !slot.fields.length) return;
  // A documented parameter takes no default as evidence for ANY of its fields, tagged or not. tsc
  // types the pattern from the tag only (`{ address: Second }` for `@param {Object} opts` plus
  // `opts.address`), reports TS2339 "Property 'other' does not exist on type '{ address: Second; }'"
  // for the sibling `other = new Other()`, and leaves it `any`; an undocumented one is `Other`.
  documented.add(slot.node.id);
  if (group[0].optional && !slot.defaultValue) return;
  if (array) return emitJsDocTupleParams(array, documentedValueType(group[0].type, 'param'), out);
  const members = documentedPaths(group);
  for (const field of slot.fields) bindJsDocField(field, members, slot, emit);
}

// In a parameter tag, a trailing '=' marks the slot optional. Keep that
// spelling on the declaration and look up the value type as for [name].
function documentedValueType(type: string, tag: string | undefined) {
  if (!type.endsWith('=') || !tag || tag.startsWith('return')) return type;
  return type.slice(0, -1).trimEnd();
}

/**
 * The anchor is the formal identifier or its whole default assignment.
 * The array hook checks the lexical owner of `Array` at that position.
 */
function emitJsDocDirectParam(
  name: string,
  type: string,
  anchor: SyntaxNode,
  out: CaptureMatch[],
  typeCaptures: TypeCaptures,
  initializer = false,
): void {
  const marker = initializer ? '@type-binding.annotation' : '@type-binding.parameter';
  out.push({
    '@type-binding.name': syntheticCapture('@type-binding.name', anchor, name),
    ...typeCaptures(anchor, documentedValueType(type, 'param')),
    [marker]: syntheticCapture(marker, anchor, '1'),
  });
}

// Method scopes and declarations arrive as separate query matches. Pair them
// by syntax identity so the call resolver can see a method's own type parameters.
type MethodTemplate = {
  declaration?: Record<string, Capture>;
  parameters?: Capture;
};

function documentedMethod(template?: MethodTemplate) {
  if (!template?.declaration || !template.parameters) return;
  template.declaration['@declaration.type-parameters'] = {
    ...template.parameters,
    name: '@declaration.type-parameters',
  };
  return template.declaration;
}

function hasDocParams(text: string) {
  return text.includes('@param') || text.includes('@arg');
}

function documentedFormals(
  slots: readonly Pick<JsParamSlot, 'plainName'>[],
  params: readonly JsDocParam[],
) {
  const tagAtFormalIndex = paramTagsByFormalIndex(params);
  const taken = tagsTakenByPatterns(slots, tagAtFormalIndex);
  const types = slots.map(({ plainName }) =>
    plainName === undefined ? undefined : directParamTag(params, plainName, taken)?.type,
  );
  return { tagAtFormalIndex, types };
}

// An implementation signature supplies no evidence for a particular overload.
function implementsOverloads(comment: SyntaxNode) {
  for (
    let prior = comment.previousNamedSibling;
    prior?.type === 'comment';
    prior = prior.previousNamedSibling
  ) {
    if (prior.text.startsWith('/**') && /(?:^|[\s*])@overload\b/u.test(jsDocTagText(prior.text)))
      return true;
  }
  return false;
}

// The graph and scope captures can observe different wrappers of the same
// syntax node. Keep the written signature independent of lexical projections.
const documentedFunctionParameters = memoizeDeclarationFact((fn: SyntaxNode) => {
  const comment = documentationNode(fn);
  if (!comment) return;
  const doc = jsDocTagText(comment.text);
  if (!hasDocParams(doc)) return;
  const params = parseJsDocParams(doc);
  if (!params.length || implementsOverloads(comment)) return;
  const formals = javascriptMethodConfig.extractParameters(fn);
  const slots = formals.map(({ name, isVariadic }) => {
    const identifier = canonicalTypeScriptName(name);
    return { plainName: !isVariadic && SIMPLE_IDENT_RE.test(identifier) ? identifier : undefined };
  });
  const { types } = documentedFormals(slots, params);
  if (!types.some(Boolean)) return;
  return formals.map((formal, i) =>
    formal.isVariadic ? formal : { ...formal, type: types[i] ?? '', rawType: types[i] ?? null },
  );
});

export function extractJsParameters(node: SyntaxNode) {
  const documented = isDocFunctionDeclaration(node)
    ? documentedFunctionParameters(node)
    : undefined;
  return documented ?? javascriptMethodConfig.extractParameters(node);
}

function writtenJsParameters(node: SyntaxNode, fallback?: readonly string[]) {
  if (!isDocFunctionDeclaration(node)) return fallback;
  const documented = documentedFunctionParameters(node);
  if (!documented) return fallback;
  const types = declarationParameterTypes(documented);
  return fallback?.at(-1) === 'params' ? [...types, '', 'params'] : types;
}

// Unions of class names can participate in direct call dispatch. An unresolved
// template slot cannot name a class in the outer scope.
function documentedUnion(type: string, comment: SyntaxNode, text: string) {
  const arms = parseJsUnionArms(type);
  if (arms && (implementsOverloads(comment) || text.includes('@overload'))) return false;
  if (text.includes('@template')) {
    const results = arms ?? [stripOuterBalancedParens(type)];
    for (const { names } of templateParameters(joinJsDocLines(text))) {
      if (names.some((name) => results.includes(name))) return false;
    }
  }
  if (arms) return true;
}

function captureSignatureTypes(
  grouped: Record<string, Capture>,
  node: SyntaxNode,
  types: readonly string[] | undefined,
  unionResults: boolean,
) {
  if (types)
    grouped['@declaration.parameter-types'] = syntheticCapture(
      '@declaration.parameter-types',
      node,
      JSON.stringify(types),
    );
  if (!unionResults || !grouped['@declaration.function'] || !isDocFunctionDeclaration(node)) return;
  const comment = documentationNode(node);
  if (!comment) return;
  const text = jsDocTagText(comment.text);
  const result = parseJsDocReturn(text);
  if (result && documentedUnion(result, comment, text))
    grouped['@declaration.return-type'] = syntheticCapture(
      '@declaration.return-type',
      node,
      result,
    );
}

function bindingFormals(fn: SyntaxNode, text: string, slots: readonly JsParamSlot[]) {
  // Named slots use the declaration's exact spelling. Destructuring needs
  // the full group of tags to bind each projected property.
  if (isDocFunctionDeclaration(fn) && slots.every((slot) => slot.plainName !== undefined)) {
    const direct = documentedFunctionParameters(fn);
    if (direct) return { tagAtFormalIndex: [], types: declarationParameterTypes(direct) };
  }
  return documentedFormals(slots, parseJsDocParams(text));
}

function emitJsDocParamsForFunction(
  text: string,
  fn: SyntaxNode | null,
  out: CaptureMatch[],
  documented: Set<number>,
  emit: EmitParamField,
  typeCaptures: TypeCaptures,
  signature?: Record<string, Capture>,
): void {
  if (!fn) return;
  const contextual = JSDOC_TYPE_TAG.test(text);
  if (!contextual && !hasDocParams(text)) return;
  const slots = collectJsParamSlots(fn);
  const { tagAtFormalIndex, types } = bindingFormals(fn, text, slots);
  // Keep the written formal for single-argument inference even when the
  // binding inside the body is projected to its constraint.
  if (signature && slots.length === 1 && slots[0].plainName && types[0])
    captureSignatureTypes(signature, fn, [types[0]], false);
  for (const [index, slot] of slots.entries()) {
    if (slot.plainName === undefined) {
      emitPatternSlotFromTag(tagAtFormalIndex[index], slot, documented, emit, out);
      continue;
    }
    const type = types[index];
    // A written callable can supply a contextual type, even if opaque.
    if (slot.defaultValue && (type || contextual)) documented.add(slot.node.id);
    if (!type) continue;
    if (!type.startsWith('{'))
      emitJsDocDirectParam(slot.plainName, type, slot.node, out, typeCaptures);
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

/** Primitive and complex JSDoc types may have no class binding. The
 * annotation still precludes substituting the initializer's type. */
function jsDocTypeComment(node: SyntaxNode | null | undefined) {
  const comment = node && precedingJsDoc(node);
  return comment && JSDOC_TYPE_TAG.test(comment) ? comment : undefined;
}

/** A cast can sit on any set of parentheses between the class and its binding. */
function classHasJsDocType(expression: SyntaxNode) {
  let parent = expression.parent;
  while (parent?.type === 'parenthesized_expression') {
    if (jsDocTypeComment(parent)) return true;
    parent = parent.parent;
  }
  return !!jsDocTypeComment(parent?.parent);
}

function wrappedJsDocType(operand: SyntaxNode) {
  let doc: string | undefined;
  for (let node = operand.parent; node?.type === 'parenthesized_expression'; node = node.parent) {
    doc = jsDocTypeComment(node) ?? doc;
  }
  return doc;
}

// A free factory supplies the base of a property chain. Keep the same
// call head as (make()).item while retaining the producer's own arguments
// and source range on its separate reference site.
function captureReturnedField(grouped: Record<string, Capture>, nodes: Record<string, SyntaxNode>) {
  const member = nodes['@reference.call.member'];
  const receiver = nodes['@reference.receiver'];
  if (!member || !receiver || !grouped['@reference.receiver']?.text.includes('(')) return false;
  const access = unwrapTransparentReceiver(receiver);
  if (access.type !== 'member_expression' && access.type !== 'subscript_expression') return false;
  const source = access.childForFieldName('object');
  if (!source) return false;
  const call = unwrapTransparentReceiver(source);
  if (call.type !== 'call_expression') return false;
  const callee = call.childForFieldName('function');
  if (callee?.type !== 'identifier') return false;
  // A cast of the call or the selected field can replace its declared type.
  if (
    (source.id !== call.id || receiver.id !== access.id) &&
    (jsDocTypeComment(member) || wrappedJsDocType(call) || wrappedJsDocType(access))
  )
    return true;
  const property = access.childForFieldName('property');
  const name =
    property?.type === 'property_identifier'
      ? canonicalTypeScriptName(property.text)
      : methodPropertyName(access.childForFieldName('index'));
  if (!name) return false;
  const encoded = encodeReceiverChain(canonicalTypeScriptName(callee.text) + '()', [
    { kind: 'field', name },
  ]);
  if (encoded)
    grouped['@reference.receiver-chain'] = syntheticCapture(
      '@reference.receiver-chain',
      receiver,
      encoded,
    );
  return true;
}

/** A JSDoc cast owns a parenthesized call's result even when the call
 * itself has a more specific return type. Only a named type supplies a target. */
function captureJsDocCallCast(grouped: Record<string, Capture>, nodes: Record<string, SyntaxNode>) {
  if (nodes['@declaration.const']) {
    const value = nodes['@declaration.name']?.parent?.childForFieldName('value');
    if (value?.type !== 'parenthesized_expression') return false;
    const operand = unwrapTransparentReceiver(value);
    return operand.type === 'identifier' && !!wrappedJsDocType(operand);
  }
  const call = nodes['@reference.call.member'];
  const receiver = nodes['@reference.receiver'];
  if (!call || receiver?.type !== 'parenthesized_expression') return false;
  const operand = unwrapTransparentReceiver(receiver);
  if (operand.type !== 'call_expression' && operand.type !== 'new_expression') return false;
  const doc = jsDocTypeComment(call) ?? wrappedJsDocType(operand);
  if (!doc) return false;
  const type = parseJsDocType(doc);
  if (type && JSDOC_IDENT_PATH_RE.test(type)) {
    grouped['@reference.receiver'] = syntheticCapture(
      '@reference.receiver',
      receiver,
      '(' + type + ') ' + operand.text,
    );
  }
  return true;
}

function precedingJsDoc(node: SyntaxNode): string | undefined {
  const comment = documentationNode(node);
  return comment && jsDocTagText(comment.text);
}

const JSDOC_THIS_TAG = /(?:^|[\s*])@this(?![$\p{ID_Continue}\p{Join_Control}-])/u;
const INLINE_DOCUMENTATION = /\{@link(?:code|plain)?(?=[\s}])[^}\r\n]*\}?|`[^`]*`/gu;
// A bare receiver can precede a description or another tag. Never truncate a
// path, a conditional type, or a composite type to its leading identifier.
const BARE_RECEIVER = new RegExp(
  String.raw`^\s+((?:typeof\s+)?${JSDOC_PARAM_DOTTED})(?=\s*$|\s+(?!extends\b)[@#$\p{ID_Start}_-])`,
  'u',
);
const JSDOC_THIS = new RegExp(String.raw`^(?:(typeof)\s+)?(${JSDOC_PARAM_DOTTED})$`, 'u');

function functionDocumentation(fn: SyntaxNode) {
  let doc = precedingJsDoc(fn);
  if (!doc) {
    const parent = initializerParent(fn);
    if (parent?.type === 'field_definition' || parent?.type === 'pair')
      doc = precedingJsDoc(parent);
    else if (parent?.type === 'variable_declarator') {
      const declaration = parent.parent;
      if (declaration?.namedChild(0)?.id === parent.id) doc = precedingJsDoc(declaration);
    }
  }
  return doc;
}

/** An unsupported written receiver must not fall back to the enclosing class. */
function declaredThis(fn: SyntaxNode): string | null | undefined {
  if (fn.type === 'arrow_function' || fn.type === 'class_static_block') return;
  const doc = functionDocumentation(fn);
  if (!doc?.includes('@this')) return;
  // Keep a non-type token so `@this {@link Other} Base` cannot become `@this Base`.
  // Strip continuation stars but keep line breaks, which can end a bare type.
  const text = doc
    .slice(0, -2)
    .replace(INLINE_DOCUMENTATION, '#')
    .replace(/\n[ \t]*\*/gu, '\n');
  const tag = JSDOC_THIS_TAG.exec(text);
  if (!tag) return;
  // A malformed first receiver also prevents using a later tag.
  const type =
    parseJsDocType(text, tag) ?? BARE_RECEIVER.exec(text.slice(tag.index + tag[0].length))?.[1];
  const match = type && JSDOC_THIS.exec(type);
  if (!match) return null;
  return match[1] ? 'typeof ' + match[2] : match[2];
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

/** Preserve the written return independently. Only resolution can tell
 * whether the qualifier is bound and which class a construction uses. */
function jsDocProducedType(
  node: SyntaxNode,
  type: string,
  shadowed: ReturnType<typeof jsDocTypeShadows>,
) {
  if (node.type !== 'function_declaration' || !type.includes('.')) return;
  const yielded = tsAwaitedType(type);
  if (
    !yielded ||
    type !== `Promise<${yielded}>` ||
    node.parent?.type !== 'program' ||
    !node.children.some((child) => child.type === 'async')
  )
    return;
  const [qualifier, member, extra] = yielded.split('.');
  if (!qualifier || !member || extra !== undefined) return;
  const expression = singleReturnExpression(node);
  if (!expression) return;
  const owner = newExprConstructorName(expression);
  if (
    owner !== member ||
    shadowed(node, [qualifier]) ||
    isSymbolShadowed(expression, owner, node.parent)
  )
    return;
  return syntheticCapture('@jsdoc.constructed-result', expression, `Promise<${owner}>`);
}

/** Only an exact typeof query preserves the immutable initializer's signature. */
function recordJsDocAlias(declaration: SyntaxNode, type: string, facts: ReceiverFacts) {
  if (!facts.valueAliases || (type !== 'any' && !/^typeof\s/u.test(type))) return;
  const key = sourceRangeKey(nodeToCapture('@type-binding.alias', declaration).range);
  const source = facts.valueAliases[key];
  if (!source) return;
  if (type === 'any') {
    // The ordinary binding pass drops any. Keep the same callable barrier
    // as a TypeScript annotation so a copied value cannot restore its result.
    facts.annotatedCallables ??= {};
    facts.annotatedCallables[key] = 'untyped';
    return;
  }
  return (
    declaration.parent?.firstChild?.type === 'const' &&
    qualifiedTypeHead(type.slice('typeof'.length).trim()) === source
  );
}

function emitJsDocVariableTypes(
  node: SyntaxNode,
  text: string,
  out: CaptureMatch[],
  typeCaptures: TypeCaptures,
  facts: ReceiverFacts,
): void {
  if (!DOC_VARIABLE_DECLARATIONS.has(node.type)) return;
  const type = parseJsDocType(text);
  if (!type) return;
  for (const declaration of node.namedChildren) {
    if (declaration?.type !== 'variable_declarator') continue;
    if (recordJsDocAlias(declaration, type, facts)) continue;
    const name = declaration.childForFieldName('name');
    if (name?.type === 'identifier')
      out.push({
        '@type-binding.name': syntheticCapture('@type-binding.name', name, name.text),
        ...typeCaptures(name, type),
        '@type-binding.annotation': syntheticCapture('@type-binding.annotation', name, '1'),
      });
  }
}

const DOC_TYPE_NAME = new RegExp(
  String.raw`(?:^|[\s*])@(?:(?:(returns?|param|arg(?:ument)?)|type)\s*\{([^{}]+)\}|type${BARE_TYPE_NAME}|(param|arg(?:ument)?)(?=\s))`,
  'gu',
);
const DOC_REFERENCE_TOKEN = new RegExp(
  String.raw`\s*(?:(${JSDOC_PARAM_DOTTED})|(\[\]|[<,>|&]))`,
  'uy',
);
const DOC_INTRINSICS = new Set([
  '*',
  'any',
  'bigint',
  'boolean',
  'false',
  'never',
  'null',
  'number',
  'object',
  'string',
  'symbol',
  'true',
  'undefined',
  'unknown',
  'void',
]);

interface DocReference {
  name: string;
  start: number;
}

// A generic can open only after a name. A comma starts another
// argument inside an open application, never a new top-level type.
function nestedTypeDepth(mark: string | undefined, depth: number, canApply: boolean) {
  if (mark === '<') return canApply ? depth + 1 : -1;
  if (mark === '>') return depth - 1;
  if (mark === ',' && !depth) return -1;
  return depth;
}

// Sticky matches must cover the entire spelling. A label in a record or
// a name inside a string is not a local reference. Keep qualifiers intact.
// Count brackets once, even for deeply nested arrays of generic types.
function collectDocReferences(value: string, start: number, out: DocReference[]) {
  let depth = 0;
  let end = 0;
  let needsName = true;
  let canApply = false;
  while (end < value.length) {
    DOC_REFERENCE_TOKEN.lastIndex = end;
    const token = DOC_REFERENCE_TOKEN.exec(value);
    if (!token) return false;
    const [, name, mark] = token;
    end = DOC_REFERENCE_TOKEN.lastIndex;
    if (Boolean(name) !== needsName) return false;
    if (name) out.push({ name, start: start + end - name.length });
    depth = nestedTypeDepth(mark, depth, canApply);
    if (depth < 0) return false;
    canApply = Boolean(name);
    needsName = mark === ',' || mark === '<' || mark === '|' || mark === '&';
  }
  return depth === 0 && !needsName;
}

function inlineParamImport(
  value: string,
  tag: string | undefined,
  text: string,
  end: number,
  named?: JsDocParam,
) {
  if (!tag || tag.startsWith('return') || !value.startsWith('import')) return;
  const imported = jsDocInlineImport(value);
  if (!imported) return;
  const name = named ?? untypedParamTag(text, paramPartStart(text, end));
  if (!name.name || name.path.length) return;
  return { formal: name.name, ...imported };
}

function* docReferences(text: string) {
  for (const match of text.matchAll(DOC_TYPE_NAME)) {
    const named = match[4] ? parseTypedParamTag(text, match.index + match[0].length) : undefined;
    const raw = named?.param.type ?? match[2] ?? match[3];
    if (!raw) continue;
    const spelling = raw.includes('\n') ? joinJsDocLines(raw, true) : raw;
    const tag = match[1] ?? match[4];
    const value = documentedValueType(spelling.trim(), tag);
    const end = named?.end ?? match.index + match[0].length;
    const start = text.lastIndexOf(raw, end - raw.length) + spelling.indexOf(value);
    const imported = inlineParamImport(value, tag, text, end, named?.param);
    if (imported) {
      yield { name: imported.path, start, signature: true, imported };
      continue;
    }
    const names: DocReference[] = [];
    if (!collectDocReferences(value, start, names)) continue;
    for (const { name, start: at } of names) yield { name, start: at, signature: !!tag };
  }
}

type DocParameterImports = Map<string, { value: string; call: string; path: string; at: Range }>;

// A type import does not introduce its terminal name into the enclosing scope.
function emitInlineParamImport(
  imported: NonNullable<ReturnType<typeof inlineParamImport>>,
  start: number,
  toRange: ReturnType<typeof docTypeRange>,
  caller: string | undefined,
  out: CaptureMatch[],
) {
  const { value, path, call, source, leaf } = imported;
  const at = toRange(start, call);
  const range = toRange(start, value);
  const token = toRange(start + value.length - leaf.length, leaf);
  const capture = (name: string, text: string) => ({ name, text, range: at });
  out.push(
    {
      '@import.statement': capture('@import.statement', call),
      '@import.kind': capture('@import.kind', 'side-effect'),
      '@import.source': capture('@import.source', source),
      '@import.type-only': capture('@import.type-only', ''),
      ...(imported.loader && { '@import.loader': capture('@import.loader', imported.loader) }),
    },
    {
      ...docTypeReference(canonicalTypeScriptName(leaf), token, caller),
      '@reference.type_reference': { name: '@reference.type_reference', text: value, range },
      '@reference.qualified-name': { name: '@reference.qualified-name', text: path, range },
    },
  );
  return { value, path, call, at };
}

/** Keep the exact type token in its comment's lexical scope. Parameter and
 * result references belong to the function even though its body starts later. */
function emitDocTypeReferences(
  node: SyntaxNode,
  text: string,
  position: SyntaxNode['startPosition'],
  filePath: string,
  shadowed: ReturnType<typeof jsDocTypeShadows>,
  importedNamespace: (root: string) => boolean,
  out: CaptureMatch[],
) {
  const toRange = docTypeRange(text, position);
  let caller: string | undefined;
  function documentedOwner() {
    if (caller) return caller;
    const fn = documentedFunction(node);
    if (!fn) return;
    caller = makeScopeId({ filePath, kind: 'Function', range: syntheticCapture('', fn, '').range });
    return caller;
  }
  function lexicalRoot(name: string) {
    if (DOC_INTRINSICS.has(name)) return;
    const dot = name.indexOf('.');
    if (dot < 0) return name;
    const root = name.slice(0, dot);
    if (importedNamespace(root)) return root;
  }
  let imports: DocParameterImports | undefined;
  for (const { name, start, signature, imported } of docReferences(text)) {
    // A field has no function scope of its own for @param or @returns.
    if (signature && node.type === 'field_definition') continue;
    if (imported) {
      imports ??= new Map();
      imports.set(
        imported.formal,
        emitInlineParamImport(imported, start, toRange, documentedOwner(), out),
      );
      continue;
    }
    const root = lexicalRoot(name);
    if (!root) continue;
    const hidden = shadowed(node, [root]);
    if (hidden && hidden !== 'parameter') continue;
    out.push(
      docTypeReference(
        name,
        toRange(start, name),
        signature ? documentedOwner() : undefined,
        hidden === 'parameter',
      ),
    );
  }
  return imports;
}

function docTypeRange(text: string, position: SyntaxNode['startPosition']) {
  let { row, column } = position;
  let cursor = 0;
  return (start: number, name: string) => {
    while (cursor < start) {
      if (text[cursor++] === '\n') {
        row++;
        column = 0;
      } else column++;
    }
    let endLine = row + 1,
      endCol = column;
    for (let i = start; i < start + name.length; i++) {
      if (text[i] === '\n') {
        endLine++;
        endCol = 0;
      } else endCol++;
    }
    return { startLine: row + 1, startCol: column, endLine, endCol };
  };
}

// The record parser excludes property names and quoted literals from type uses.
function templateTypeReferences(value: string, start: number) {
  const out: DocReference[] = [];
  if (!value.startsWith('{')) return collectDocReferences(value, start, out) ? out : [];
  for (const { type, typeStart } of parseJsDocInlineRecord(value) ?? []) {
    if (typeStart === undefined) continue;
    const before = out.length;
    if (!collectDocReferences(type, start + typeStart, out)) out.length = before;
  }
  return out;
}

// Type parameters are written before their owner. The declaration and the
// references in constraints and defaults all belong to that declaration.
function jsDocTypeParameters(
  nodes: Record<string, SyntaxNode>,
  grouped: Record<string, Capture>,
  filePath: string,
  out: CaptureMatch[],
  methods: Map<number, MethodTemplate>,
) {
  const fn = nodes['@declaration.function'];
  const declaration =
    nodes['@declaration.class'] ?? (isDocFunctionDeclaration(fn) ? fn : undefined);
  const node = declaration ?? nodes['@scope.function'];
  if (!node || (!declaration && node.type !== 'method_definition')) return;
  const doc = documentationNode(node);
  if (!doc) return;
  const raw = doc.text;
  if (!raw.includes('@template')) return;
  const text = joinJsDocLines(jsDocTagText(raw), true);
  const toRange = docTypeRange(raw, doc.startPosition);
  const owner = makeScopeId({
    filePath,
    kind: nodes['@declaration.class'] ? 'Class' : 'Function',
    range: syntheticCapture('', node, '').range,
  });
  const parameters = documentedParameters(text, toRange, (name, range, local) => {
    out.push(docTypeReference(name, range, owner, local));
  });
  if (!parameters.length) return;
  const tag = declaration ? '@declaration.type-parameters' : '@scope.type-parameters';
  grouped[tag] = syntheticCapture(tag, node, '<' + parameters.join(',') + '>');
  methods.set(node.id, { ...methods.get(node.id), parameters: grouped[tag] });
}

function documentedParameters(
  text: string,
  toRange: ReturnType<typeof docTypeRange>,
  reference: (name: string, range: Range, local: boolean) => void,
  declared?: TypeParameter[],
) {
  const tags = [...templateParameters(text)];
  const parameters: string[] = [];
  let localNames: Set<string> | undefined;
  function references(value?: string, start?: number) {
    if (!value || start === undefined) return;
    for (const ref of templateTypeReferences(value, start)) {
      if (DOC_INTRINSICS.has(ref.name)) continue;
      // Only references to these template parameters, including later ones,
      // need the future declaration scope. Other names resolve at the comment.
      localNames ??= new Set(tags.flatMap((tag) => tag.names));
      reference(ref.name, toRange(ref.start, ref.name), localNames.has(ref.name));
    }
  }
  for (const { names, bound, boundStart, defaultType, defaultStart } of tags) {
    const [first, ...rest] = names;
    if (declared) {
      declared.push({ name: first, bound, defaultType });
      for (const name of rest) declared.push({ name });
    }
    const parameter = bound ? first + ' extends ' + bound : first;
    parameters.push(defaultType ? parameter + ' = ' + defaultType : parameter, ...rest);
    references(bound, boundStart);
    references(defaultType, defaultStart);
  }
  return parameters;
}

function aliasTemplates(prefix: string, location: ReturnType<typeof docTypeRange>) {
  const tags = prefix.slice(3).trim();
  if (!tags) return;
  if (!tags.startsWith('@template')) return null;
  const parameters: TypeParameter[] = [];
  const references: Capture[] = [];
  const params = documentedParameters(
    prefix,
    location,
    (text, range) => {
      references.push({ name: '@reference.name', text, range });
    },
    parameters,
  );
  if (!params.length || new Set(parameters.map((p) => p.name)).size !== parameters.length)
    return null;
  return { parameters, references, list: '<' + params.join(',') + '>' };
}

function readPropertyTag(text: string, start: number) {
  const property = /^@prop(?:erty)?(?=[\s{])/u.exec(text.slice(start));
  if (!property) return;
  const group = extractBalancedBraces(text, start + property[0].length);
  if (!group) return;
  const name = /^\s+/u.exec(text.slice(group.end));
  if (!name) return;
  const at = group.end + name[0].length;
  const tag = JSDOC_PARAM_PATH_RE.exec(text.slice(at));
  if (!tag) return;
  const path = tag[1] ?? tag[2];
  const type = group.content;
  const members = type.startsWith('{')
    ? parseJsDocInlineRecord(type, 0, path.split('.'))
    : undefined;
  if (members === null) return;
  const optionalEnd = tag[1] ? at + tag[0].indexOf(path) + path.length : undefined;
  return { type, path, end: at + tag[0].length, optionalEnd, members };
}

function documentedAlias(doc: SyntaxNode, owner: SyntaxNode, tags: string, first: number) {
  const body = joinJsDocLines(tags.slice(0, -2), true);
  const at = docTypeRange(doc.text, doc.startPosition);
  const templates = aliasTemplates(body.slice(0, first), at);
  // Share one forward-only source cursor. Each reader sees just the tags
  // belonging to its declaration, with offsets relative to its own @.
  return (name: string, offset: number, end: number) => {
    if (templates === null) return;
    const section = body.slice(offset, end);
    const text = section.trimEnd();
    const location = (start: number, token: string) => at(offset + start, token);
    const callback = text.startsWith('@callback');
    const extended = callback || text.includes('@prop');
    const range = location(0, extended ? section : text);
    const header = { text, location, templates, range };
    if (callback) return localCallback(doc, name, owner, header);
    const group = extractBalancedBraces(text, '@typedef'.length);
    if (!group) return;
    const members = group.content.startsWith('{')
      ? parseJsDocInlineRecord(group.content)
      : undefined;
    if (members === null) return;
    return localDocType(doc, name, owner, { ...header, group, members, readPropertyTag });
  };
}

function docTypeReference(
  name: string,
  range: Range,
  caller?: string,
  scoped = false,
): CaptureMatch {
  const leaf = name.lastIndexOf('.') + 1;
  return {
    '@reference.type_reference': { name: '@reference.type_reference', text: name, range },
    '@reference.name': {
      name: '@reference.name',
      text: leaf ? name.slice(leaf) : name,
      range: leaf ? { ...range, startCol: range.startCol + leaf } : range,
    },
    ...(leaf && {
      '@reference.qualified-name': { name: '@reference.qualified-name', text: name, range },
    }),
    '@reference.lookup-purpose': { name: '@reference.lookup-purpose', text: 'type', range },
    ...(caller && {
      '@reference.caller-scope': { name: '@reference.caller-scope', text: caller, range },
      ...(scoped && {
        '@reference.lookup-scope': { name: '@reference.lookup-scope', text: caller, range },
      }),
    }),
  };
}

function emitJsDocReturnBinding(
  node: SyntaxNode,
  comment: SyntaxNode,
  text: string,
  out: CaptureMatch[],
  typeCaptures: TypeCaptures,
  shadowed: ReturnType<typeof jsDocTypeShadows>,
) {
  const returnType = parseJsDocReturn(text);
  if (
    !returnType ||
    (isDocFunctionDeclaration(node) && documentedUnion(returnType, comment, text) === false)
  )
    return;
  const name = documentedReturnName(node);
  if (!name) return;
  const getter = node.type === 'method_definition' && hasMethodModifier(node, 'get');
  if (getter && hasMethodModifier(node, 'static')) return;
  const constructed = jsDocProducedType(node, returnType, shadowed);
  out.push({
    '@type-binding.name': syntheticCapture('@type-binding.name', node, name),
    ...typeCaptures(node, returnType),
    ...(constructed && { '@jsdoc.constructed-result': constructed }),
    '@type-binding.return': syntheticCapture('@type-binding.return', node, node.type),
    ...(getter && {
      '@type.member-return': syntheticCapture('@type.member-return', node, ''),
    }),
  });
}

/** A parameter binds in the function. Its template constraint is written outside it. */
function jsDocParameterScope(node: SyntaxNode, filePath: string) {
  const parent = node.parent?.type === 'export_statement' ? node.parent.parent : node.parent;
  if (!parent) return;
  const owner = parent.parent;
  if (parent.type === 'class_body' && owner)
    return makeScopeId({ filePath, kind: 'Class', range: syntheticCapture('', owner, '').range });
  if (parent.type === 'statement_block' && owner && JS_FUNCTION_BODY_OWNER_TYPES.has(owner.type))
    return makeScopeId({
      filePath,
      kind: 'Function',
      range: syntheticCapture('', owner, '').range,
    });
  const range = syntheticCapture('', parent, '').range;
  if (parent.type === 'program') return makeScopeId({ filePath, kind: 'Module', range });
  if (parent.type === 'object') return makeScopeId({ filePath, kind: 'Object', range });
  if (
    parent.type === 'statement_block' &&
    (BLOCK_BINDING_CHILD_TYPES.has(node.type) || blockDeclaresBinding(parent))
  )
    return makeScopeId({ filePath, kind: 'Block', range });
}

// Function bodies share the function's scope. Do not move a block-local
// typedef into its parent if the parser did not retain that block.
function jsDocImportOwner(block: SyntaxNode) {
  if (block.type === 'program') return block;
  if (block.type !== 'statement_block') return;
  const owner = block.parent;
  if (owner && JS_FUNCTION_BODY_OWNER_TYPES.has(owner.type)) return owner;
  return blockDeclaresBinding(block) ? block : undefined;
}

/** A declaration in the function body cannot shadow the type of a parameter. */
function documentedParamTypes(
  node: SyntaxNode,
  filePath: string,
  capture: TypeCaptures,
  text: string,
  shadowed: ReturnType<typeof jsDocTypeShadows>,
  importedNamespace: (root: string) => boolean,
): TypeCaptures {
  let scope: string | undefined;
  const parameter: TypeCaptures = (anchor, type) => {
    const binding = capture(anchor, type, node.parent ?? node);
    if (binding['@type.lookup-scope']) return binding;
    scope ??= jsDocParameterScope(node, filePath);
    if (!scope) return binding;
    return {
      ...binding,
      '@type.lookup-scope': syntheticCapture('@type.lookup-scope', anchor, scope),
    };
  };
  if (!text.includes('@template')) return parameter;
  scope = jsDocParameterScope(node, filePath);
  return jsDocTemplateBound(text, node, scope, shadowed, capture, parameter, importedNamespace);
}

// The checker attaches each @overload to the same function declaration.
// Keep the result contract separate from the signature of its implementation.
function documentedOverloads(comment: SyntaxNode, emit: (node: SyntaxNode, text: string) => void) {
  const blocks: string[] = [];
  for (
    let block: SyntaxNode | null = comment;
    block?.type === 'comment';
    block = block.previousNamedSibling
  ) {
    const raw = block.text;
    if (!raw.startsWith('/**') || !raw.includes('@overload')) continue;
    const text = jsDocTagText(raw);
    if (block.id !== comment.id) emit(block, text);
    blocks.push(text);
  }
  const signatures: { parameterTypes: string[]; returnType: string }[] = [];
  for (const block of blocks.reverse()) {
    if (/(?:^|[\s*])@(?:template|type|this|callback)\b/u.test(block)) return;
    const parts = block.split(/(?:^|[\s*])@overload(?=[\s{]|$)/u);
    for (const body of parts.slice(1)) {
      const params = parseJsDocParams(body);
      const result = parseJsDocReturn(body);
      if (
        !result ||
        !SIMPLE_IDENT_RE.test(result) ||
        params.some((p) => !p.type || p.path.length || p.optional)
      )
        return;
      signatures.push({ parameterTypes: params.map((p) => p.type), returnType: result });
    }
  }
  return signatures.length ? signatures : undefined;
}

function parameterImportCaptures(
  capture: TypeCaptures,
  context: DocTypes,
  text: string,
  imports?: DocParameterImports,
): TypeCaptures {
  if (!imports && !text.includes('import')) return capture;
  return (anchor, type, scope) => {
    if (!INLINE_PARAM_IMPORT.test(type)) return capture(anchor, type, scope);
    const name = anchor.childForFieldName('left') ?? anchor;
    const imported = imports?.get(canonicalTypeScriptName(name.text));
    // The module expression cannot collide with an ordinary lexical name.
    // Preserve the full spelling if the projection is unsupported.
    let root = type;
    if (imported?.value === (type.includes('\n') ? joinJsDocLines(type, true) : type)) {
      root = imported.call;
      const { row, column } = anchor.startPosition;
      context.projections ??= {};
      context.projections[row + 1 + ':' + column] = {
        kind: 'import',
        type: imported.path,
        at: imported.at,
      };
    }
    return {
      '@type-binding.type': syntheticCapture('@type-binding.type', anchor, root),
      '@type.projection': syntheticCapture('@type.projection', anchor, type),
    };
  };
}

function synthesizeJsDocBindings(
  root: SyntaxNode,
  out: CaptureMatch[],
  emit: EmitParamField,
  filePath: string,
  facts: ReceiverFacts,
  templates?: ReadonlyMap<number, MethodTemplate>,
  projections?: TypeProjections,
) {
  const documented = new Set<number>();
  const nodes = root.descendantsOfType([...DOC_DECLARATIONS, 'comment']);
  const context = {
    out,
    owner: jsDocImportOwner,
    localType: documentedAlias,
    programImport(doc: SyntaxNode) {
      const locate = docTypeRange(doc.text, doc.startPosition);
      return (specifier: string, start: number, loader?: 'import' | 'require') => {
        const { startLine, startCol } = locate(start, '');
        facts.programImports ??= [];
        facts.programImports.push({
          specifier,
          at: { startLine, startCol },
          ...(loader && { loader }),
        });
      };
    },
    projections,
    filePath,
    typeRef(token: Capture, range: Range) {
      if (DOC_INTRINSICS.has(token.text)) return;
      const caller = makeScopeId({ filePath, kind: 'Class', range });
      out.push(docTypeReference(token.text, token.range, caller, true));
    },
  };
  const shadowed = jsDocTypeShadows(nodes, context);
  const typeCaptures = jsDocArrayTypeCaptures(out, shadowed, context);
  // A bare tail of an unbound qualified type must never enter lexical lookup.
  // Read the existing import captures once, only for files that need them.
  let namespaces: Set<string> | undefined;
  function recordOverloads(node: SyntaxNode, comment: SyntaxNode) {
    if (!isDocFunctionDeclaration(node)) return;
    const signatures = documentedOverloads(comment, (block, doc) =>
      emitDocTypeReferences(
        node,
        doc,
        block.startPosition,
        filePath,
        shadowed,
        importedNamespace,
        out,
      ),
    );
    if (signatures) {
      context.projections ??= {};
      context.projections[node.startPosition.row + 1 + ':' + node.startPosition.column] = {
        kind: 'overloads',
        signatures,
      };
    }
  }

  function importedNamespace(name: string) {
    if (!namespaces) {
      namespaces = new Set();
      for (const match of out) {
        const alias = match['@import.alias'];
        if (alias && match['@import.kind']?.text === 'namespace') namespaces.add(alias.text);
      }
    }
    return namespaces.has(name);
  }
  function inlineDefault(comment: SyntaxNode) {
    const parent = comment.parent?.type;
    if (
      parent !== 'formal_parameters' &&
      parent !== 'assignment_pattern' &&
      parent !== 'parenthesized_expression'
    )
      return;
    const target = comment.nextNamedSibling;
    const initializer = target?.type === 'parenthesized_expression';
    const param = initializer ? outerParenthesizedExpression(target).parent : target;
    if (param?.type !== 'assignment_pattern' || param.parent?.type !== 'formal_parameters') return;
    const name = param.childForFieldName('left');
    const fn = param.parent.parent;
    if (name?.type !== 'identifier' || !fn) return;
    const text = jsDocTypeComment(target);
    if (!text) return;
    const blocked = initializer && documented.has(param.id);
    documented.add(param.id);
    const type = parseJsDocType(text);
    if (!type) return;
    emitDocTypeReferences(
      fn,
      text,
      comment.startPosition,
      filePath,
      shadowed,
      importedNamespace,
      out,
    );
    if (blocked) return;
    emitJsDocDirectParam(
      canonicalTypeScriptName(name.text),
      type,
      initializer ? name : param,
      out,
      documentedParamTypes(fn, filePath, typeCaptures, text, shadowed, importedNamespace),
      initializer,
    );
  }
  for (const node of nodes) {
    if (node.type === 'comment') {
      inlineDefault(node);
      continue;
    }
    const comment = documentationNode(node);
    if (!comment) continue;
    const text = jsDocTagText(comment.text);
    const imports = emitDocTypeReferences(
      node,
      text,
      comment.startPosition,
      filePath,
      shadowed,
      importedNamespace,
      out,
    );
    if (node.type === 'field_definition') {
      const field = jsDocBindableFieldName(node);
      if (field) emitJsDocFieldBinding(text, field, out);
      continue;
    }
    recordOverloads(node, comment);
    emitJsDocParamsForFunction(
      text,
      documentedFunction(node),
      out,
      documented,
      emit,
      documentedParamTypes(
        node,
        filePath,
        parameterImportCaptures(typeCaptures, context, text, imports),
        text,
        shadowed,
        importedNamespace,
      ),
      templates && documentedMethod(templates.get(node.id)),
    );
    emitJsDocReturnBinding(node, comment, text, out, typeCaptures, shadowed);
    emitJsDocVariableTypes(node, text, out, typeCaptures, facts);
  }
  return { documented, projections: context.projections };
}

// ─── Destructuring / for-of / instanceof (shared with TS captures) ───────

function synthesizeDestructuringBindings(
  root: SyntaxNode,
  out: CaptureMatch[],
  facts: ReceiverFacts,
): void {
  // An earlier destructured slot can be the source of a later pattern.
  for (const node of root.descendantsOfType('variable_declarator')) {
    const nameNode = node.childForFieldName('name');
    const valueNode = node.childForFieldName('value');
    if (nameNode === null || valueNode === null) continue;
    if (nameNode.type === 'array_pattern') emitDestructuredParams(node, nameNode, out);
    else if (nameNode.type !== 'object_pattern') continue;
    if (valueNode.type === 'identifier')
      captureDestructuredAliases(node, nameNode, valueNode.text, facts, out);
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

function matchingJsDocTypeArguments(entries: readonly JsDocHeritageEntry[], baseSpelling: string) {
  for (const entry of entries) {
    if (entry.heritageKind === 'EXTENDS' && entry.emitName === baseSpelling) return entry;
  }
}

function emitBaseTypeReferences(
  entry: JsDocHeritageEntry,
  comment: SyntaxNode,
  node: SyntaxNode,
  filePath: string,
  out: CaptureMatch[],
) {
  if (entry.argumentStart === undefined) return;
  const names: DocReference[] = [];
  const start = entry.argumentStart - entry.emitName.length;
  if (!collectDocReferences(entry.emitName + entry.typeArguments, start, names)) return;
  const locate = docTypeRange(comment.text, comment.startPosition);
  const owner = makeScopeId({
    filePath,
    kind: 'Class',
    range: syntheticCapture('', node, '').range,
  });
  // The runtime base already owns the inheritance reference.
  for (const { name, start: offset } of names) {
    if (offset >= entry.argumentStart && !DOC_INTRINSICS.has(name))
      out.push(docTypeReference(name, locate(offset, name), owner, true));
  }
}

function emitJsDocImplements(
  node: SyntaxNode,
  entries: readonly JsDocHeritageEntry[],
  out: CaptureMatch[],
): void {
  const nameAnchor = classNameAnchor(node) ?? node;
  const seen = new Set<string>();
  for (const entry of entries) {
    if (entry.heritageKind !== 'IMPLEMENTS' || seen.has(entry.emitName)) continue;
    seen.add(entry.emitName);
    out.push({
      // Both anchors must agree for a bare tag to see a classic-script global.
      '@reference.inherits': nodeToCapture('@reference.inherits', nameAnchor),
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
) {
  const heritage = node.namedChildren.find((child) => child?.type === 'class_heritage') ?? null;
  if (heritage === null) return;
  // Emit for `(identifier)` and `(member_expression)` bases — matching the
  // legacy heritage shape descriptor (`call_expression` HOC bases excluded).
  for (const child of heritage.namedChildren) {
    if (child === null) continue;
    const base = unwrapTransparentReceiver(child);
    const qualified = qualifiedHeritageName(base);
    if (base.type !== 'identifier' && !qualified) continue;
    const nameNode = qualified ? base.childForFieldName('property') : base;
    if (!nameNode) continue;
    const spelling = qualified ?? canonicalTypeScriptName(nameNode.text);
    const entry = matchingJsDocTypeArguments(entries, spelling);
    out.push({
      '@reference.inherits': nodeToCapture('@reference.inherits', base),
      '@reference.name': syntheticCapture('@reference.name', nameNode, spelling),
      '@reference.lookup-purpose': syntheticCapture('@reference.lookup-purpose', base, 'value'),
      ...(qualified && {
        '@reference.qualified-name': syntheticCapture('@reference.qualified-name', base, qualified),
      }),
      ...(entry?.typeArguments && {
        '@reference.type-arguments': syntheticCapture(
          '@reference.type-arguments',
          base,
          entry.typeArguments,
        ),
      }),
    });
    if (entry?.typeArguments) return entry;
  }
}

/**
 * Emit inheritance references for named classes and anonymous default
 * exports. The JavaScript `extends` clause supplies the single EXTENDS base.
 * A matching JSDoc `@extends` or `@augments` can supply its type arguments.
 * Each distinct JSDoc `@implements` target supplies an IMPLEMENTS reference.
 * Call-expression bases such as `extends withFoo(Bar)` stay on the ordinary
 * call-resolution path (#1943, #1951).
 */
function synthesizeJsInheritanceReferences(
  root: SyntaxNode,
  out: CaptureMatch[],
  filePath: string,
  facts: ReceiverFacts,
): void {
  function emitFor(node: SyntaxNode) {
    const doc = documentationNode(node);
    const entries = doc ? parseJsDocHeritage(jsDocTagText(doc.text)) : [];
    const base = emitClassHeritageReferences(node, entries, out);
    if (base && doc) {
      facts.documentedBase = true;
      emitBaseTypeReferences(base, doc, node, filePath, out);
    }
    if (entries.length > 0) emitJsDocImplements(node, entries, out);
  }
  const stack: SyntaxNode[] = [root];
  for (;;) {
    const node = stack.pop();
    if (node === undefined) break;
    for (const child of node.namedChildren) {
      if (child !== null) stack.push(child);
    }

    if (node.type === 'class_declaration' || (node.type === 'class' && classNameAnchor(node)))
      emitFor(node);
  }
}

// ─── Main emitter ──────────────────────────────────────────────────────────

// Documented parameters can be rebound by a predicate even in a file
// without record declarations or instanceof checks.
function jsGuardEvidence(
  sourceText: string,
  previous: PreviousStatement,
  hasParameterDocs: boolean,
) {
  const records = sourceText.includes('@typedef');
  const checkCalls = records || mayClearReceiver(sourceText);
  if (
    !checkCalls &&
    !sourceText.includes('instanceof') &&
    !(hasParameterDocs && /\bif\b|&&|\|\||\?/.test(sourceText))
  )
    return;
  const guards = {};
  return {
    guards,
    invocationGuard: checkCalls ? createInvocationGuard(sourceText, previous, guards) : undefined,
  };
}

function documentMethodVisibility(node: SyntaxNode, doc: string | undefined) {
  const tag =
    doc?.includes('@') &&
    node.parent?.type === 'class_body' &&
    /(?:^|[\s*])@(private|protected)(?![$\p{ID_Continue}\p{Join_Control}-])/u.exec(
      doc.replace(INLINE_DOCUMENTATION, '#'),
    )?.[1];
  return tag === 'private' || tag === 'protected' ? tag : undefined;
}

/** A guarded method and the class it returns may be in different modules. */
function recordJsClassProjection(anchor: SyntaxNode | undefined, projections?: TypeProjections) {
  const body = anchor?.childForFieldName('body');
  if (!anchor || !body || body.namedChildCount > INTERSECTION_LIMIT) return projections;
  return recordProjection(anchor, body, projections);
}

export function emitJsScopeCaptures(
  sourceText: string,
  filePath: string,
  cachedTree?: unknown,
  sourceMeta?: {
    scriptLanguage?: string;
    parseContext?: string;
    thisMemberUsesFunctionLabel?: boolean;
  },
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
  tree = recoverJsTsSyntax(tree, sourceText);

  setTreeParseContext(tree, sourceMeta?.parseContext);

  const rawMatches = getJsScopeQuery(grammarPath).matches(tree.rootNode);
  // Export evidence, read once per file (see `ts-js-export-marker.ts`).
  const exportEvidence = collectEsmExportEvidence(
    tree.rootNode,
    sourceText,
    fixedNodeModuleFormat(filePath),
  );
  const out: CaptureMatch[] = [];
  const groupedChoices = new Map<Capture, SyntaxNode>();
  const propertyLoops = new Map<number, PropertyLoopContext | null>();
  const previousStatements = new Map<number, SyntaxNode | null>();
  const previousStatement = (node: SyntaxNode) =>
    previousPropertyStatement(node, previousStatements);
  const definiteBodies = new Map<number, boolean>();
  const hasParameterDocs = hasDocParams(sourceText);
  const evidence = jsGuardEvidence(sourceText, previousStatement, hasParameterDocs);
  const guards = evidence?.guards;
  const invocations: IndexedInvocations = { calls: {}, members: {} };
  let hasPrototype = false;
  function classifyAccess(
    grouped: Record<string, Capture>,
    groupedNodes: Record<string, SyntaxNode>,
  ) {
    const memberAccess = groupedNodes['@reference.read.member'];
    // The captured property name already includes decoded identifier escapes.
    if (memberAccess && grouped['@reference.name']?.text === 'prototype') hasPrototype = true;
    if (!classifyMemberAccess(grouped, groupedNodes, groupedChoices, SUPER_CALL_BOUNDARIES))
      return false;
    const call = memberAccess && groupedNodes['@reference.call.member'];
    if (guards && (call || groupedNodes['@type-binding.member-alias'])) {
      recordPropertyGuard(guards, groupedNodes, memberAccess, previousStatement);
      if (call && evidence?.invocationGuard?.(call) === 'unavailable') {
        invocations.callGuards ??= {};
        invocations.callGuards[sourceRangeKey(grouped['@reference.call.member'].range)] =
          'unavailable';
      }
    }
    return true;
  }

  let projections: TypeProjections | undefined;
  const hasReceiverDocs = sourceText.includes('@this');
  const hasTypeDocs = sourceText.includes('@type');
  const unionResults = sourceText.includes('@return') && sourceText.includes('|');
  const templates = sourceText.includes('@template')
    ? new Map<number, MethodTemplate>()
    : undefined;
  const returnedCallables: ReturnedCallables = {};
  const copiedMutator = mayCopyMutator(sourceText);
  const receiverFacts: ReceiverFacts = {};
  let lastResource: { id: number; valid: boolean } | undefined;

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
      grouped[tag] = tsJsScopeCapture(tag, c.node);
      groupedNodes[tag] = c.node;
    }
    projections = recordJsClassProjection(groupedNodes['@declaration.class'], projections);
    if (templates) jsDocTypeParameters(groupedNodes, grouped, filePath, out, templates);
    const resultName = hasTypeDocs && groupedNodes['@call-result-assignment.lhs'];
    if (
      resultName &&
      !grouped['@call-result-assignment.element'] &&
      jsDocTypeComment(resultName.parent?.parent)
    )
      continue;
    if (!classifyAccess(grouped, groupedNodes)) continue;
    const resource = groupedNodes['@declaration.const'];
    if (resource?.type === 'using_declaration') {
      if (lastResource?.id !== resource.id)
        lastResource = { id: resource.id, valid: validResourceDeclaration(resource) };
      if (!lastResource.valid) continue;
    }
    const literalKey = groupedNodes['@literal.key'];
    if (literalKey) {
      const literal = methodPropertyName(literalKey, filePath);
      const key = literal ?? declaredSymbolKey(literalKey);
      if (key === undefined) continue;
      const tag = grouped['@declaration.name'] ? '@declaration.name' : '@reference.name';
      grouped[tag] = { ...grouped[tag], text: key };
      delete grouped['@literal.key'];
      if (tag === '@declaration.name' && (literal === undefined || key.includes('.'))) {
        grouped['@declaration.literal-member-name'] = syntheticCapture(
          '@declaration.literal-member-name',
          literalKey,
          key,
        );
      }
    }
    if (
      closureFieldInitializer(groupedNodes['@declaration.property']) ||
      !synthesizeTsJsClassIdentity(grouped, groupedNodes, classHasJsDocType)
    )
      continue;
    if (Object.keys(grouped).length === 0) continue;
    captureIteration(grouped, groupedNodes['@type-binding.alias']);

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
      captureFactoryReturn(returnedCallables, unbound, grouped['@callable.unbound'].range);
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
      if (
        arrowNode !== null &&
        (isBlockedDefaultExportHoc(arrowNode) || isComponentHelper(arrowNode))
      ) {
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

      if (
        arrowNode !== null &&
        !keepThisMemberDeclaration(
          arrowNode,
          tree.rootNode,
          grouped,
          groupedNodes,
          sourceMeta?.thisMemberUsesFunctionLabel,
        )
      ) {
        continue;
      }
    }

    const exportAnchor = grouped['@declaration.function'];
    if (exportAnchor !== undefined) {
      const fnNode = findFunctionNode(
        tree.rootNode,
        exportAnchor.range,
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
        const parameterTypes = hasParameterDocs
          ? writtenJsParameters(fnNode, arity.parameterTypes)
          : arity.parameterTypes;
        captureSignatureTypes(grouped, fnNode, parameterTypes, unionResults);
        if (grouped['@declaration.method']) {
          const doc = precedingJsDoc(fnNode);
          if (templates && doc?.includes('@template'))
            templates.set(fnNode.id, { ...templates.get(fnNode.id), declaration: grouped });
          captureTsJsMethodReturn(fnNode, grouped, doc && parseJsDocReturn(doc));
          projections = recordTsJsMethodAccess(
            fnNode,
            grouped,
            filePath,
            projections,
            documentMethodVisibility(fnNode, doc),
          );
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
        const { tagged, evidence } = captureTsJsArguments(
          grouped,
          callNode,
          returnedCallables,
          hasTypeDocs ? argumentCast : undefined,
          copiedMutator,
        );
        if (evidence) {
          receiverFacts.callArguments ??= {};
          receiverFacts.callArguments[callRangeKey(grouped[callAnchor.name].range)] = evidence;
        }
        if (grouped['@reference.call.free'] && !tagged)
          captureResultCall(returnedCallables, callNode, callAnchor.range);
      }
    }

    // Structural receiver chain for a call whose receiver is itself an
    // expression, so resolution can type it by folding over structure
    // instead of re-parsing the receiver's source text. Self-gating: a
    // non-call match, an absent receiver, or a chain with no nameable base
    // all leave `grouped` untouched.
    if (!hasTypeDocs || !captureJsDocCallCast(grouped, groupedNodes)) {
      captureTsJsReceiver(grouped, groupedNodes, receiverFacts);
      if (!captureReturnedField(grouped, groupedNodes))
        synthesizeReceiverChainCapture(
          grouped,
          groupedNodes['@reference.receiver'],
          methodPropertyName,
          isElementIndex ?? jsSubscriptSelectsElement,
        );
    }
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
        captureNestedPrototypeMethod(hasPrototype, fnNode, out);
        const synth = synthesizeTsReceiverBinding(
          fnNode,
          hasReceiverDocs ? declaredThis(fnNode) : undefined,
        );
        if (synth !== null) out.push(synth);
      }
    }
  }

  // Post-query synthesis passes.
  const namedTree = indexNamedTree(tree.rootNode);
  const localImports = synthesizeTsLocalImports(namedTree, filePath, out, {
    exportSpecifiers: exportEvidence?.localSpecifiers,
    cachedTree,
    receiverGuards: guards,
    typeOnlyImports: sourceText.includes('@import') ? jsDocImportNames : undefined,
    onProgramRequire(specifier, { row, column }) {
      const at = { startLine: row + 1, startCol: column };
      receiverFacts.programImports ??= [];
      receiverFacts.programImports.push({ specifier, at, loader: 'require' });
    },
    documentedTemplates: templates,
    hasDeclaredType: (declaration) => {
      if (
        declaration.type !== 'function_declaration' &&
        declaration.type !== 'generator_function_declaration' &&
        declaration.type !== 'function_expression' &&
        declaration.type !== 'arrow_function'
      )
        return !!jsDocTypeComment(declaration);
      const doc = functionDocumentation(declaration);
      return !!doc && /(?:^|[\s*])@(?:type|returns?|overload|template)\b/u.test(doc);
    },
    receiverFacts,
    returnedCallables,
  });
  synthesizeCjsModuleExports(namedTree, filePath, out, localImports);
  capturePrototypeCalls(
    hasPrototype,
    namedTree,
    out,
    receiverFacts,
    localImports.writtenModuleBindings,
  );
  const emitField = createParamFieldEmitter(out);
  const bindings = synthesizeJsDocBindings(
    tree.rootNode,
    out,
    emitField,
    filePath,
    receiverFacts,
    templates,
    projections,
  );
  synthesizeJsDestructuredParamDefaults(tree.rootNode, bindings.documented, emitField, out);
  // Calls and documentation are captured in separate passes.
  receiverFacts.programImports?.sort(
    (a, b) => a.at.startLine - b.at.startLine || a.at.startCol - b.at.startCol,
  );
  recordCommonJsModuleKind(
    tree.rootNode,
    filePath,
    sourceText,
    undefined,
    receiverFacts.callArguments,
  );
  recordParamAccessGuards(tree.rootNode, filePath, out);
  synthesizeConstructorFieldBindings(tree.rootNode, out);
  synthesizeDestructuringBindings(tree.rootNode, out, receiverFacts);
  synthesizeForOfMapTupleBindings(tree.rootNode, out);
  synthesizeJsInheritanceReferences(tree.rootNode, out, filePath, receiverFacts);
  out.push(
    ...synthesizeCallableFlowCaptures(
      namedTree,
      scopedCallableOptions(JS_CALLABLE_CAPTURE_OPTIONS, localImports.selectCallable),
    ),
  );
  applyCallableAliases(
    out,
    localImports.callableAliases,
    localImports.indexedCalls,
    groupedChoices,
    localImports.selectCallable,
  );
  if (localImports.varRedeclarations) dropRebindingFacts(out, localImports.varRedeclarations);

  recordConditionalEsmExports(filePath, exportEvidence, out);
  recordReturnedCallables(filePath, returnedCallables);
  preservePromiseShadows(out, tree.rootNode, localImports, receiverFacts);
  recordAwaitedValue(filePath, receiverFacts);
  recordReceiverGuards(filePath, guards, bindings.projections);
  recordIndexedInvocationFacts(filePath, invocations);
  return out;
}
