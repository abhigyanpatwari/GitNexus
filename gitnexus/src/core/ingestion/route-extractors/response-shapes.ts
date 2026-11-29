/**
 * Response shape extraction from route handler file content.
 * Detects .json() calls (JS/TS) and json_encode() calls (PHP),
 * extracts top-level keys, and classifies by HTTP status code.
 */

/** Return the status code (group 1) from the last match, or undefined. */
function lastMatchGroup(text: string, pattern: RegExp): number | undefined {
  const matches = [...text.matchAll(pattern)];
  if (matches.length === 0) return undefined;
  return parseInt(matches[matches.length - 1][1], 10);
}

/** Build the {responseKeys, errorKeys} result, deduplicating and omitting empty. */
function buildShapeResult(
  successKeys: string[],
  errKeys: string[],
): { responseKeys?: string[]; errorKeys?: string[] } {
  return {
    ...(successKeys.length > 0 ? { responseKeys: [...new Set(successKeys)] } : {}),
    ...(errKeys.length > 0 ? { errorKeys: [...new Set(errKeys)] } : {}),
  };
}

/**
 * Detect an HTTP status code associated with a .json() call.
 */
export function detectStatusCode(
  content: string,
  jsonMatchPos: number,
  closingBracePos: number,
): number | undefined {
  const lookbackStart = Math.max(0, jsonMatchPos - 200);
  const before = content.slice(lookbackStart, jsonMatchPos);
  const statusChainMatch = before.match(/\.status\s*\(\s*(\d{3})\s*\)\s*$/);
  if (statusChainMatch) {
    return parseInt(statusChainMatch[1], 10);
  }
  if (closingBracePos > 0) {
    const afterFirstArg = content.slice(closingBracePos + 1, closingBracePos + 150);
    const secondArgMatch = afterFirstArg.match(/^\s*,\s*\{[^}]*status\s*:\s*(\d{3})/);
    if (secondArgMatch) {
      return parseInt(secondArgMatch[1], 10);
    }
  }
  const extendedBefore = content.slice(Math.max(0, jsonMatchPos - 300), jsonMatchPos);
  if (/new\s+Response\s*\(\s*JSON\s*\.stringify\s*$/.test(extendedBefore) && closingBracePos > 0) {
    const afterStringify = content.slice(closingBracePos + 1, closingBracePos + 200);
    const respStatusMatch = afterStringify.match(/^\s*\)\s*,\s*\{[^}]*status\s*:\s*(\d{3})/);
    if (respStatusMatch) {
      return parseInt(respStatusMatch[1], 10);
    }
  }
  return undefined;
}

const IDENTIFIER_START = /[a-zA-Z_$]/;
const IDENTIFIER_PART = /[a-zA-Z0-9_$]/;

/** Characters an operand cannot end with: after one, a slash opens a regular expression. */
const BEFORE_REGEX = new Set('(,=:[!&|?{};+-*%<>~^');
/** Words that take an expression. They are never an operand, so the same holds after them. */
const EXPRESSION_KEYWORDS = new Set([
  'return',
  'typeof',
  'case',
  'do',
  'else',
  'in',
  'instanceof',
  'new',
  'delete',
  'void',
  'throw',
  'yield',
  'await',
]);
/** Statements whose parenthesized head is followed by a statement, not by an operator. */
const CONTROL_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

/**
 * Index of the quote that closes the string or the template literal opened at
 * `open`, or -1. A `${ … }` substitution is code, with braces and literals of
 * its own, and is skipped as such.
 */
function stringEnd(content: string, open: number): number {
  const quote = content[open];
  for (let i = open + 1; i < content.length; i++) {
    const ch = content[i];
    if (ch === '\\') {
      i++;
    } else if (ch === quote) {
      return i;
    } else if (quote === '`' && ch === '$' && content[i + 1] === '{') {
      const close = objectLiteralKeys(content, i + 1).close;
      if (close === -1) return -1;
      i = close;
    }
  }
  return -1;
}

/** Index of the last character of the comment that starts at `start`, or -1 when none does. */
function commentEnd(content: string, start: number): number {
  if (content[start] !== '/') return -1;
  if (content[start + 1] === '/') {
    const lineEnd = content.indexOf('\n', start);
    return lineEnd === -1 ? content.length - 1 : lineEnd;
  }
  if (content[start + 1] === '*') {
    const close = content.indexOf('*/', start + 2);
    return close === -1 ? content.length - 1 : close + 1;
  }
  return -1;
}

/** Index of the slash that closes the regular expression literal opened at `open`, or -1. */
function regexEnd(content: string, open: number): number {
  let inClass = false;
  for (let i = open + 1; i < content.length; i++) {
    const ch = content[i];
    if (ch === '\n') return -1;
    if (ch === '\\') i++;
    else if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) return i;
  }
  return -1;
}

/** The first character at or after `from` that is neither white space nor in a comment. */
function nextSignificant(content: string, from: number): string {
  for (let i = from; i < content.length; i++) {
    if (/\s/.test(content[i])) continue;
    const comment = commentEnd(content, i);
    if (comment === -1) return content[i];
    i = comment;
  }
  return '';
}

/** The word that ends at `last`; empty for a property name, which follows a dot. */
function wordEndingAt(content: string, last: number): string {
  let start = last + 1;
  while (start > 0 && IDENTIFIER_PART.test(content[start - 1])) start--;
  return content[start - 1] === '.' ? '' : content.slice(start, last + 1);
}

/**
 * Whether a slash opens a regular expression after the character at `last`,
 * the last significant one. After an operand it divides: a name, a number, a
 * literal, a closing bracket, `x++`. After an operator, an opening bracket, a
 * block or a word such as `return`, no operand is there to divide.
 */
function regexMayFollow(content: string, last: number, afterControlHead: boolean): boolean {
  const previous = content[last];
  // `if (ready) /x/.test(name)`, against `(a + b) / 2`.
  if (previous === ')') return afterControlHead;
  if ((previous === '+' || previous === '-') && content[last - 1] === previous) return false;
  return BEFORE_REGEX.has(previous) || EXPRESSION_KEYWORDS.has(wordEndingAt(content, last));
}

/**
 * Top-level keys of the object literal that opens at `open`, and the index of
 * its closing brace, -1 when it does not close.
 *
 * A property starts at the opening brace and after each top-level comma. Its
 * key is an identifier or a quoted string before a colon, or a shorthand
 * identifier before a comma or the closing brace. What follows the colon is
 * the value: it names no key, whatever identifiers it holds (`data: items`,
 * `ok: true`, `count: list.length`, `state: done ? ready : pending`). A
 * spread, a computed key and a method name no key either.
 */
function objectLiteralKeys(content: string, open: number): { keys: string[]; close: number } {
  const keys: string[] = [];
  // Brackets opened inside the object and not closed yet: `{`, `[`, `(`, and
  // `c` for the parenthesis of an `if`, `while`, `for` or `with` head.
  const opened: string[] = [];
  let inKey = true;
  // Index of the last significant character, and whether it is a `)` that
  // closed such a head: both tell a regular expression from a division.
  let last = open;
  let afterControlHead = false;
  for (let j = open + 1; j < content.length; j++) {
    const ch = content[j];
    if (/\s/.test(ch)) continue;
    const comment = commentEnd(content, j);
    if (comment !== -1) {
      j = comment;
      continue;
    }
    const atTopLevel = opened.length === 0;
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = stringEnd(content, j);
      if (end === -1) break;
      if (atTopLevel && inKey && nextSignificant(content, end + 1) === ':') {
        keys.push(content.slice(j + 1, end));
      }
      j = end;
    } else if (ch === '/' && regexMayFollow(content, last, afterControlHead)) {
      const end = regexEnd(content, j);
      if (end !== -1) j = end;
    } else if (ch === '{' || ch === '[') {
      opened.push(ch);
    } else if (ch === '(') {
      opened.push(CONTROL_KEYWORDS.has(wordEndingAt(content, last)) ? 'c' : '(');
    } else if (ch === '}') {
      // Closes its block, and with it whatever text the scan could not read
      // left open inside.
      const block = opened.lastIndexOf('{');
      if (block === -1) return { keys, close: j };
      opened.length = block;
    } else if (ch === ')' || ch === ']') {
      const top = opened[opened.length - 1];
      if (ch === ']' ? top === '[' : top === '(' || top === 'c') opened.pop();
      afterControlHead = ch === ')' && top === 'c';
    } else if (atTopLevel && ch === ',') {
      inKey = true;
    } else if (atTopLevel && inKey && (ch === ':' || ch === '.')) {
      // A colon ends the key. A dot opens a spread, which is all expression.
      inKey = false;
    } else if (atTopLevel && inKey && IDENTIFIER_START.test(ch)) {
      let end = j + 1;
      while (end < content.length && IDENTIFIER_PART.test(content[end])) end++;
      const next = nextSignificant(content, end);
      if (next === ':' || next === ',' || next === '}') keys.push(content.slice(j, end));
      j = end - 1;
    }
    last = j;
  }
  return { keys, close: -1 };
}

/**
 * Extract response shapes from JS/TS handler file content.
 */
export function extractResponseShapes(content: string): {
  responseKeys?: string[];
  errorKeys?: string[];
} {
  const successKeys: string[] = [];
  const errKeys: string[] = [];
  const jsonPattern = /\.json\s*\(/g;
  let jsonMatch;
  while ((jsonMatch = jsonPattern.exec(content)) !== null) {
    const matchPos = jsonMatch.index;
    const startIdx = matchPos + jsonMatch[0].length;
    let i = startIdx;
    while (i < content.length && content[i] !== '{' && content[i] !== ')') i++;
    if (i >= content.length || content[i] !== '{') continue;
    const { keys: callKeys, close: closingBracePos } = objectLiteralKeys(content, i);
    if (callKeys.length === 0) continue;
    const status = detectStatusCode(content, matchPos, closingBracePos);
    if (status !== undefined && status >= 400) {
      errKeys.push(...callKeys);
    } else {
      successKeys.push(...callKeys);
    }
  }
  return buildShapeResult(successKeys, errKeys);
}

/**
 * Find the last exit/die boundary in a string.
 * Matches: exit; exit(N); die; die('msg'); die($var);
 * Returns the index AFTER the boundary.
 */
function findLastExitBoundary(text: string): number {
  const pattern = /\b(exit|die)\s*(\([^)]*\))?\s*;/g;
  let lastEnd = -1;
  let m;
  while ((m = pattern.exec(text)) !== null) {
    lastEnd = m.index + m[0].length;
  }
  return lastEnd;
}

function detectPHPStatusCode(content: string, jsonEncodePos: number): number | undefined {
  const lookbackStart = Math.max(0, jsonEncodePos - 300);
  let before = content.slice(lookbackStart, jsonEncodePos);
  const boundaryEnd = findLastExitBoundary(before);
  if (boundaryEnd !== -1) {
    before = before.slice(boundaryEnd);
  }
  return (
    lastMatchGroup(before, /http_response_code\s*\(\s*(\d{3})\s*\)/g) ??
    lastMatchGroup(before, /header\s*\(\s*['"]HTTP\/[\d.]+\s+(\d{3})/g) ??
    // CGI/FastCGI format
    lastMatchGroup(before, /header\s*\(\s*['"]Status:\s*(\d{3})/g)
  );
}

function findMatchingBracket(
  content: string,
  openPos: number,
  open: string,
  close: string,
): number {
  let depth = 0;
  let inString: string | null = null;
  for (let j = openPos; j < content.length; j++) {
    const ch = content[j];
    if (inString) {
      if (ch === '\\') {
        j++;
        continue;
      }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === open) {
      depth++;
      continue;
    }
    if (ch === close) {
      depth--;
      if (depth === 0) return j;
      continue;
    }
  }
  return -1;
}

function extractPHPArrayKeys(arrayContent: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let inString: string | null = null;
  const topLevelRanges: Array<[number, number]> = [];
  let rangeStart = 0;
  for (let i = 0; i < arrayContent.length; i++) {
    const ch = arrayContent[i];
    if (inString) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === inString) inString = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === '[' || ch === '(' || ch === '{') {
      if (depth === 0) topLevelRanges.push([rangeStart, i]);
      depth++;
    } else if (ch === ']' || ch === ')' || ch === '}') {
      depth--;
      if (depth === 0) rangeStart = i + 1;
    }
  }
  if (depth === 0) topLevelRanges.push([rangeStart, arrayContent.length]);
  for (const [start, end] of topLevelRanges) {
    const segment = arrayContent.slice(start, end);
    const localPattern = /(['"])([a-zA-Z_][a-zA-Z0-9_]*)\1\s*=>/g;
    let m;
    while ((m = localPattern.exec(segment)) !== null) {
      keys.push(m[2]);
    }
  }
  return keys;
}

export function extractPHPResponseShapes(content: string): {
  responseKeys?: string[];
  errorKeys?: string[];
} {
  const successKeys: string[] = [];
  const errKeys: string[] = [];
  const jsonEncodePattern = /json_encode\s*\(/g;
  let match;
  while ((match = jsonEncodePattern.exec(content)) !== null) {
    const matchPos = match.index;
    const startIdx = matchPos + match[0].length;
    let i = startIdx;
    while (i < content.length && /\s/.test(content[i])) i++;
    if (i >= content.length) continue;
    let arrayEnd = -1;
    const openChar = content[i];
    if (openChar === '[') {
      arrayEnd = findMatchingBracket(content, i, '[', ']');
    } else if (content.slice(i, i + 6) === 'array(') {
      i += 5;
      arrayEnd = findMatchingBracket(content, i, '(', ')');
    } else {
      continue;
    }
    if (arrayEnd === -1) continue;
    const arrayContent = content.slice(i + 1, arrayEnd);
    const callKeys = extractPHPArrayKeys(arrayContent);
    if (callKeys.length === 0) continue;
    const status = detectPHPStatusCode(content, matchPos);
    if (status !== undefined && status >= 400) {
      errKeys.push(...callKeys);
    } else {
      successKeys.push(...callKeys);
    }
  }
  return buildShapeResult(successKeys, errKeys);
}
