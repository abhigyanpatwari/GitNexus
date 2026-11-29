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

/** Characters that open or close a bracket. */
const BRACKETS = new Set('{}[]()');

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

/** Index of the white space at `start` or of the last character of the comment that starts there, or -1. */
function triviaEnd(content: string, start: number): number {
  return /\s/.test(content[start]) ? start : commentEnd(content, start);
}

/** The first character at or after `from` that is neither white space nor in a comment. */
function nextSignificant(content: string, from: number): string {
  let i = from;
  while (i < content.length) {
    const trivia = triviaEnd(content, i);
    if (trivia === -1) return content[i];
    i = trivia + 1;
  }
  return '';
}

/**
 * Index of the quote that closes the string or the template literal opened at
 * `open`, or -1. A `${ … }` substitution is code, with braces and literals of
 * its own, and is skipped as such.
 */
function stringEnd(content: string, open: number): number {
  const quote = content[open];
  let i = open + 1;
  while (i < content.length) {
    const ch = content[i];
    if (ch === quote) return i;
    if (ch === '\\') {
      i += 2;
    } else if (quote === '`' && ch === '$' && content[i + 1] === '{') {
      const close = objectLiteralKeys(content, i + 1).close;
      if (close === -1) return -1;
      i = close + 1;
    } else {
      i += 1;
    }
  }
  return -1;
}

/** Index of the slash that closes the regular expression literal opened at `open`, or -1. */
function regexEnd(content: string, open: number): number {
  let inClass = false;
  let i = open + 1;
  while (i < content.length && content[i] !== '\n') {
    const ch = content[i];
    if (ch === '/' && !inClass) return i;
    if (ch === '\\') i += 1;
    else if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    i += 1;
  }
  return -1;
}

/** Index after the identifier that starts at `start`. */
function identifierEnd(content: string, start: number): number {
  let end = start + 1;
  while (end < content.length && IDENTIFIER_PART.test(content[end])) end += 1;
  return end;
}

/** The word that ends at `last`; empty for a property name, which follows a dot. */
function wordEndingAt(content: string, last: number): string {
  let start = last + 1;
  while (start > 0 && IDENTIFIER_PART.test(content[start - 1])) start -= 1;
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

/** A scan in progress over an object literal. */
interface ObjectScan {
  readonly content: string;
  readonly keys: string[];
  /**
   * Brackets opened inside the object and not closed yet: `{`, `[`, `(`, and
   * `c` for the parenthesis of an `if`, `while`, `for` or `with` head.
   */
  readonly opened: string[];
  /** Whether the scan stands where a property starts, before its colon. */
  inKey: boolean;
  /**
   * Index of the last significant character, and whether it is a `)` that
   * closed such a head: both tell a regular expression from a division.
   */
  last: number;
  afterControlHead: boolean;
}

/** Reads the string at `at`, a key when a colon follows it where a property starts. */
function stringToken(scan: ObjectScan, at: number): number {
  const { content } = scan;
  const end = stringEnd(content, at);
  if (end === -1) return content.length;
  if (scan.opened.length === 0 && scan.inKey && nextSignificant(content, end + 1) === ':') {
    scan.keys.push(content.slice(at + 1, end));
  }
  return end;
}

/** Closes a bracket inside the object. */
function closeBracket(scan: ObjectScan, ch: string): void {
  const { opened } = scan;
  if (ch === '}') {
    // Closes its block, and with it whatever text the scan could not read
    // left open inside.
    opened.length = opened.lastIndexOf('{');
    return;
  }
  const top = opened.at(-1);
  if (ch === ']' ? top === '[' : top === '(' || top === 'c') opened.pop();
  scan.afterControlHead = ch === ')' && top === 'c';
}

/** Opens or closes a bracket inside the object. */
function bracketToken(scan: ObjectScan, ch: string): void {
  if (ch === '{' || ch === '[') {
    scan.opened.push(ch);
  } else if (ch === '(') {
    const head = CONTROL_KEYWORDS.has(wordEndingAt(scan.content, scan.last));
    scan.opened.push(head ? 'c' : '(');
  } else {
    closeBracket(scan, ch);
  }
}

/** Reads a top-level token: the comma, the colon or the key of a property. */
function propertyToken(scan: ObjectScan, at: number): number {
  const { content } = scan;
  const ch = content[at];
  if (ch === ',') {
    scan.inKey = true;
  } else if (scan.inKey && (ch === ':' || ch === '.')) {
    // A colon ends the key. A dot opens a spread, which is all expression.
    scan.inKey = false;
  } else if (scan.inKey && IDENTIFIER_START.test(ch)) {
    const end = identifierEnd(content, at);
    const next = nextSignificant(content, end);
    if (next === ':' || next === ',' || next === '}') scan.keys.push(content.slice(at, end));
    return end - 1;
  }
  return at;
}

/** Reads the token that starts at `at` and returns the index of its last character. */
function tokenEnd(scan: ObjectScan, at: number): number {
  const { content } = scan;
  const ch = content[at];
  if (ch === '"' || ch === "'" || ch === '`') return stringToken(scan, at);
  if (ch === '/' && regexMayFollow(content, scan.last, scan.afterControlHead)) {
    const end = regexEnd(content, at);
    return end === -1 ? at : end;
  }
  if (BRACKETS.has(ch)) {
    bracketToken(scan, ch);
    return at;
  }
  return scan.opened.length === 0 ? propertyToken(scan, at) : at;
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
  const scan: ObjectScan = {
    content,
    keys: [],
    opened: [],
    inKey: true,
    last: open,
    afterControlHead: false,
  };
  let at = open + 1;
  while (at < content.length) {
    const trivia = triviaEnd(content, at);
    if (trivia !== -1) {
      at = trivia + 1;
    } else if (content[at] === '}' && !scan.opened.includes('{')) {
      return { keys: scan.keys, close: at };
    } else {
      scan.last = tokenEnd(scan, at);
      at = scan.last + 1;
    }
  }
  return { keys: scan.keys, close: -1 };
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
