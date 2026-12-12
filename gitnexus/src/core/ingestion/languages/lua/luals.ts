/**
 * LuaLS (`---` / `---@...`) annotation parser.
 *
 * Extracts structured metadata (`---@class`, `---@field`, `---@param`, `---@return`, `---@type`)
 * along with exact 1-based line / 0-based UTF-16 column ranges for comment-anchored
 * declarations and `@reference.type` / `@reference.inherits` sites.
 */

import type { Range } from 'gitnexus-shared';
import type { FieldVisibility } from '../../field-types.js';
import type { SyntaxNode } from '../../utils/ast-helpers.js';

export const LUA_LUALS_PRIMITIVE_TYPES: ReadonlySet<string> = new Set([
  'any',
  'unknown',
  'nil',
  'boolean',
  'number',
  'integer',
  'string',
  'table',
  'function',
  'thread',
  'userdata',
  'lightuserdata',
]);

export interface LuaLsIdentifierSpan {
  readonly name: string;
  readonly range: Range; // 1-based line, 0-based UTF-16 col
}

export interface LuaLsClassTag {
  readonly name: string;
  readonly nameRange: Range;
  readonly bases: readonly LuaLsIdentifierSpan[];
  readonly commentNode: SyntaxNode;
}

export interface LuaLsFieldTag {
  readonly name: string;
  readonly nameRange: Range;
  readonly rawType: string;
  readonly typeRefs: readonly LuaLsIdentifierSpan[];
  readonly visibility?: FieldVisibility;
  readonly optional: boolean;
  readonly commentNode: SyntaxNode;
}

export interface LuaLsParamTag {
  readonly name: string;
  readonly rawType: string;
  readonly typeRefs: readonly LuaLsIdentifierSpan[];
  readonly optional: boolean;
  readonly commentNode: SyntaxNode;
}

export interface LuaLsReturnTag {
  readonly rawType: string;
  readonly typeRefs: readonly LuaLsIdentifierSpan[];
  readonly commentNode: SyntaxNode;
}

export interface LuaLsTypeTag {
  readonly rawTypes: readonly string[];
  readonly typeRefs: readonly LuaLsIdentifierSpan[];
  readonly commentNode: SyntaxNode;
}

export interface LuaLsAnnotationBlock {
  readonly classes: readonly LuaLsClassTag[];
  readonly fields: readonly LuaLsFieldTag[];
  readonly params: readonly LuaLsParamTag[];
  readonly returns: readonly LuaLsReturnTag[];
  readonly types: readonly LuaLsTypeTag[];
  readonly comments: readonly SyntaxNode[];
}

const VISIBILITY_MAP: Readonly<Record<string, FieldVisibility>> = {
  public: 'public',
  private: 'private',
  protected: 'protected',
  package: 'package',
};

const EMPTY_BLOCK: LuaLsAnnotationBlock = {
  classes: [],
  fields: [],
  params: [],
  returns: [],
  types: [],
  comments: [],
};

function makeSingleLineRange(line1: number, startCol: number, endCol: number): Range {
  return {
    startLine: line1,
    startCol,
    endLine: line1,
    endCol,
  };
}

/**
 * Scan a LuaLS type expression substring starting at `baseCol` on `line1` and
 * extract every user-defined type identifier (excluding `LUA_LUALS_PRIMITIVE_TYPES`
 * and field labels inside `{ k: T }` / `fun(a: T)` parameter names).
 */
export function extractLuaLsTypeIdentifiers(
  typeText: string,
  line1: number,
  baseCol: number,
): LuaLsIdentifierSpan[] {
  const refs: LuaLsIdentifierSpan[] = [];
  const len = typeText.length;
  let i = 0;
  let inFunParams = 0;

  while (i < len) {
    const ch = typeText[i];
    if (ch === '"' || ch === "'") {
      // Skip string literal types like `"foo"|"bar"`
      const quote = ch;
      i++;
      while (i < len && typeText[i] !== quote) {
        if (typeText[i] === '\\') i++;
        i++;
      }
      if (i < len) i++;
      continue;
    }
    if (ch === '(') {
      if (inFunParams > 0) inFunParams++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (inFunParams > 0) inFunParams--;
      i++;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i++;
      while (i < len && /[A-Za-z0-9_.]/.test(typeText[i])) i++;
      const token = typeText.slice(start, i);
      if (token === 'fun' && typeText[i] === '(') {
        inFunParams = 1;
        i++;
        continue;
      }
      // Skip parameter/field labels immediately followed by optional `?` and `:`
      let look = i;
      while (look < len && typeText[look] === ' ') look++;
      if (typeText[look] === '?') {
        look++;
        while (look < len && typeText[look] === ' ') look++;
      }
      if (typeText[look] === ':') {
        continue;
      }
      // Split dotted type paths (e.g. `A.B`) into the whole qualified leaf or segments.
      if (token.includes('.')) {
        const parts = token.split('.');
        let segOffset = start;
        for (const part of parts) {
          if (part.length > 0 && !LUA_LUALS_PRIMITIVE_TYPES.has(part)) {
            refs.push({
              name: part,
              range: makeSingleLineRange(
                line1,
                baseCol + segOffset,
                baseCol + segOffset + part.length,
              ),
            });
          }
          segOffset += part.length + 1;
        }
      } else if (!LUA_LUALS_PRIMITIVE_TYPES.has(token)) {
        refs.push({
          name: token,
          range: makeSingleLineRange(line1, baseCol + start, baseCol + i),
        });
      }
      continue;
    }
    i++;
  }
  return refs;
}

/**
 * Split a type expression from trailing LuaLS description text (separated by
 * `# ...` or whitespace outside `<...>`, `(...)`, `{...}`, `[...]`, and around `|`/`,`).
 */
function splitTypePrefix(rest: string): { rawType: string; endIndex: number } {
  let i = 0;
  const len = rest.length;
  let angle = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let inQuote: string | null = null;

  while (i < len) {
    const ch = rest[i];
    if (inQuote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      i++;
      continue;
    }
    if (ch === '<') angle++;
    else if (ch === '>' && angle > 0) angle--;
    else if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '{') brace++;
    else if (ch === '}' && brace > 0) brace--;
    else if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
      if (ch === '#') break;
      if (/\s/.test(ch)) {
        // Peek ahead: if next non-space token is `|` or `,` or `&`, continue the type expression.
        let look = i;
        while (look < len && /\s/.test(rest[look])) look++;
        const next = rest[look];
        if (next === '|' || next === '&') {
          i = look + 1;
          while (i < len && /\s/.test(rest[i])) i++;
          continue;
        }
        // Also if the previous non-space char was `|` or `&`, keep going.
        let prev = i - 1;
        while (prev >= 0 && /\s/.test(rest[prev])) prev--;
        if (prev >= 0 && (rest[prev] === '|' || rest[prev] === '&')) {
          i = look;
          continue;
        }
        break;
      }
    }
    i++;
  }
  const rawType = rest.slice(0, i).trim();
  return { rawType, endIndex: i };
}

/** Split comma-separated top-level types for `---@type A, B`. */
function splitCommaTypes(text: string): { raw: string; offset: number }[] {
  const results: { raw: string; offset: number }[] = [];
  let angle = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let inQuote: string | null = null;
  let start = 0;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const ch = text[i];
    if (inQuote) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === '#' && angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
      const part = text.slice(start, i);
      const trimmed = part.trim();
      if (trimmed) {
        results.push({ raw: trimmed, offset: start + part.indexOf(trimmed) });
      }
      return results;
    }
    if (ch === '<') angle++;
    else if (ch === '>' && angle > 0) angle--;
    else if (ch === '(') paren++;
    else if (ch === ')' && paren > 0) paren--;
    else if (ch === '{') brace++;
    else if (ch === '}' && brace > 0) brace--;
    else if (ch === '[') bracket++;
    else if (ch === ']' && bracket > 0) bracket--;
    else if (ch === ',' && angle === 0 && paren === 0 && brace === 0 && bracket === 0) {
      const part = text.slice(start, i);
      const trimmed = part.trim();
      if (trimmed) {
        results.push({ raw: trimmed, offset: start + part.indexOf(trimmed) });
      }
      start = i + 1;
    }
  }
  const tail = text.slice(start);
  const trimmed = tail.trim();
  if (trimmed) {
    const { rawType } = splitTypePrefix(trimmed);
    if (rawType) {
      results.push({ raw: rawType, offset: start + tail.indexOf(trimmed) });
    }
  }
  return results;
}

/**
 * Parse a single `---@...` comment node. Returns null if the comment is not a LuaLS directive.
 */
export function parseLuaLsComment(
  commentNode: SyntaxNode,
):
  | { readonly kind: 'class'; readonly tag: LuaLsClassTag }
  | { readonly kind: 'field'; readonly tag: LuaLsFieldTag }
  | { readonly kind: 'param'; readonly tag: LuaLsParamTag }
  | { readonly kind: 'return'; readonly tag: LuaLsReturnTag }
  | { readonly kind: 'type'; readonly tag: LuaLsTypeTag }
  | null {
  const text = commentNode.text;
  if (!text.startsWith('---@')) return null;
  const line1 = commentNode.startPosition.row + 1;
  const nodeCol = commentNode.startPosition.column;

  const directiveMatch = /^---@([a-zA-Z_]+)\s+([\s\S]*)$/.exec(text);
  if (!directiveMatch) return null;
  const directive = directiveMatch[1];
  const rest = directiveMatch[2];
  const restCol = nodeCol + text.indexOf(rest, 4 + directive.length);

  if (directive === 'class') {
    // ---@class [exact] Name [(exact)] [: Base1, Base2]
    const m =
      /^(?:\(exact\)\s+)?([A-Za-z_][A-Za-z0-9_.]*)(?:\s*\([^)]*\))?(?:\s*:\s*([^#\r\n]+))?/.exec(
        rest,
      );
    if (!m) return null;
    const rawName = m[1];
    const nameOffset = rest.indexOf(rawName);
    const leafName = rawName.includes('.') ? rawName.slice(rawName.lastIndexOf('.') + 1) : rawName;
    const leafOffset = rawName.includes('.')
      ? nameOffset + rawName.lastIndexOf('.') + 1
      : nameOffset;
    const nameRange = makeSingleLineRange(
      line1,
      restCol + leafOffset,
      restCol + leafOffset + leafName.length,
    );
    const bases: LuaLsIdentifierSpan[] = [];
    if (m[2]) {
      const basesText = m[2];
      const basesStart = rest.indexOf(basesText, nameOffset + rawName.length);
      let cursor = 0;
      for (const seg of basesText.split(',')) {
        const trimmed = seg.trim();
        const segIdx = basesText.indexOf(seg, cursor);
        if (trimmed) {
          const clean = /^[A-Za-z_][A-Za-z0-9_.]*/.exec(trimmed)?.[0];
          if (clean && !LUA_LUALS_PRIMITIVE_TYPES.has(clean)) {
            const innerOff = seg.indexOf(clean);
            const colStart = restCol + basesStart + segIdx + innerOff;
            bases.push({
              name: clean,
              range: makeSingleLineRange(line1, colStart, colStart + clean.length),
            });
          }
        }
        cursor = segIdx + seg.length + 1;
      }
    }
    return {
      kind: 'class',
      tag: { name: rawName, nameRange, bases, commentNode },
    };
  }

  if (directive === 'field') {
    // ---@field [public|private|protected|package] name[?] Type [desc]
    const m =
      /^(?:(public|private|protected|package)\s+)?([A-Za-z_][A-Za-z0-9_]*)(\?)?\s+([\s\S]+)$/.exec(
        rest,
      );
    if (!m) return null;
    const visibility = m[1] ? VISIBILITY_MAP[m[1]] : undefined;
    const fieldName = m[2];
    const optional = m[3] === '?';
    const afterVis = m[1] ? rest.indexOf(m[1]) + m[1].length : 0;
    const nameOffset = rest.indexOf(fieldName, afterVis);
    const nameRange = makeSingleLineRange(
      line1,
      restCol + nameOffset,
      restCol + nameOffset + fieldName.length,
    );
    const typeRest = m[4];
    const typeRestOffset = rest.indexOf(typeRest, nameOffset + fieldName.length);
    const { rawType } = splitTypePrefix(typeRest);
    if (!rawType) return null;
    const typeRefs = extractLuaLsTypeIdentifiers(rawType, line1, restCol + typeRestOffset);
    return {
      kind: 'field',
      tag: {
        name: fieldName,
        nameRange,
        rawType,
        typeRefs,
        visibility,
        optional,
        commentNode,
      },
    };
  }

  if (directive === 'param') {
    // ---@param name[?] Type [desc]
    const m = /^([A-Za-z_][A-Za-z0-9_]*|\.\.\.)(\?)?\s+([\s\S]+)$/.exec(rest);
    if (!m) return null;
    const paramName = m[1];
    const optional = m[2] === '?';
    const typeRest = m[3];
    const typeRestOffset = rest.indexOf(typeRest, paramName.length);
    const { rawType } = splitTypePrefix(typeRest);
    if (!rawType) return null;
    const typeRefs = extractLuaLsTypeIdentifiers(rawType, line1, restCol + typeRestOffset);
    return {
      kind: 'param',
      tag: { name: paramName, rawType, typeRefs, optional, commentNode },
    };
  }

  if (directive === 'return') {
    // ---@return Type [name] [desc]
    const { rawType } = splitTypePrefix(rest);
    if (!rawType) return null;
    const typeOffset = rest.indexOf(rawType);
    const typeRefs = extractLuaLsTypeIdentifiers(rawType, line1, restCol + typeOffset);
    return {
      kind: 'return',
      tag: { rawType, typeRefs, commentNode },
    };
  }

  if (directive === 'type') {
    // ---@type Type1[, Type2]
    const parts = splitCommaTypes(rest);
    if (parts.length === 0) return null;
    const rawTypes: string[] = [];
    const typeRefs: LuaLsIdentifierSpan[] = [];
    for (const part of parts) {
      rawTypes.push(part.raw);
      typeRefs.push(...extractLuaLsTypeIdentifiers(part.raw, line1, restCol + part.offset));
    }
    return {
      kind: 'type',
      tag: { rawTypes, typeRefs, commentNode },
    };
  }

  return null;
}

/**
 * Collect contiguous leading `---` comments immediately preceding `anchorNode`
 * (allowing blank-line gap of 0 lines — contiguous line-by-line doc block).
 */
export function collectLeadingLuaLsComments(anchorNode: SyntaxNode): SyntaxNode[] {
  const comments: SyntaxNode[] = [];
  let expectedLine = anchorNode.startPosition.row - 1;
  let cur = anchorNode.previousSibling;
  while (cur) {
    if (cur.type === 'comment') {
      if (cur.endPosition.row < expectedLine) break;
      if (!cur.text.startsWith('---')) break;
      comments.unshift(cur);
      expectedLine = cur.startPosition.row - 1;
      cur = cur.previousSibling;
      continue;
    }
    // Some grammars place leading comments as siblings on the parent or skip anonymous tokens
    break;
  }
  return comments;
}

/** Parse all LuaLS directives in the contiguous `---` comment block immediately preceding `anchorNode`. */
export function parseLeadingLuaLsAnnotations(anchorNode: SyntaxNode): LuaLsAnnotationBlock {
  const comments = collectLeadingLuaLsComments(anchorNode);
  if (comments.length === 0) return EMPTY_BLOCK;
  const classes: LuaLsClassTag[] = [];
  const fields: LuaLsFieldTag[] = [];
  const params: LuaLsParamTag[] = [];
  const returns: LuaLsReturnTag[] = [];
  const types: LuaLsTypeTag[] = [];
  for (const comment of comments) {
    const parsed = parseLuaLsComment(comment);
    if (!parsed) continue;
    switch (parsed.kind) {
      case 'class':
        classes.push(parsed.tag);
        break;
      case 'field':
        fields.push(parsed.tag);
        break;
      case 'param':
        params.push(parsed.tag);
        break;
      case 'return':
        returns.push(parsed.tag);
        break;
      case 'type':
        types.push(parsed.tag);
        break;
    }
  }
  return { classes, fields, params, returns, types, comments };
}

/**
 * Unwrap LuaLS array or table-value types for `elementTypeOf`:
 * - `T[]` -> `T`
 * - `table<integer, T>` / `table<number, T>` / `table<string, T>` -> `T`
 */
export function unwrapLuaArrayOrTableValue(rawType: string): string | undefined {
  const t = rawType.trim();
  if (t.endsWith('[]')) {
    const inner = t.slice(0, -2).trim();
    return inner.length > 0 ? inner : undefined;
  }
  const tableMatch = /^table\s*<\s*[^,<>]+\s*,\s*([^<>]+)\s*>$/.exec(t);
  if (tableMatch) {
    const val = tableMatch[1].trim();
    return val.length > 0 ? val : undefined;
  }
  return undefined;
}
