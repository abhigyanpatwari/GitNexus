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

const IDENTIFIER_START = /[\p{ID_Start}$_]/u;
const IDENTIFIER_PART = /[\p{ID_Continue}$\u200c\u200d]/u;
/** Where a line ends: a line comment and a regular expression literal stop there. */
const LINE_END = /[\n\r\u2028\u2029]/;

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
/** Among them, the words a block follows, where the others take an object literal. */
const BLOCK_KEYWORDS = new Set(['do', 'else']);
/** Statements whose parenthesized head is followed by a statement, not by an operator. */
const CONTROL_KEYWORDS = new Set(['if', 'while', 'for', 'with']);

/** Characters that open or close a bracket. */
const BRACKETS = new Set('{}[]()');
const OPENING = new Set('{[(');
const CLOSING = new Set('}])');
/** What a bracket adds to the depth of a group. */
const GROUP_STEP = new Map([
  ...[...OPENING].map((bracket): [string, number] => [bracket, 1]),
  ...[...CLOSING].map((bracket): [string, number] => [bracket, -1]),
]);
/** What an angle bracket adds to the depth of type arguments. */
const ANGLE_STEP = new Map([
  ['<', 1],
  ['>', -1],
]);
/** What a closing brace closes: a block or an object literal. */
const BRACES = '{o';

/** Index of the last character of the comment that starts at `start`, or -1 when none does. */
function commentEnd(content: string, start: number): number {
  if (content[start] !== '/') return -1;
  if (content[start + 1] === '/') {
    const lineEnd = content.slice(start).search(LINE_END);
    return lineEnd === -1 ? content.length - 1 : start + lineEnd;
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
  while (i < content.length && !LINE_END.test(content[i])) {
    const ch = content[i];
    if (ch === '/' && !inClass) return i;
    if (ch === '\\') i += 1;
    else if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    i += 1;
  }
  return -1;
}

/**
 * Index of the last character of the string or the comment that starts at
 * `at`, `at` itself for any other character, -1 for a string that does not
 * close.
 */
function textEnd(content: string, at: number): number {
  const ch = content[at];
  if (ch === '"' || ch === "'" || ch === '`') return stringEnd(content, at);
  const comment = commentEnd(content, at);
  return comment === -1 ? at : comment;
}

/**
 * Index of the bracket that closes the one opened at `open`, or -1. Strings
 * and comments inside are skipped.
 */
function groupEnd(content: string, open: number): number {
  let depth = 0;
  let i = open;
  while (i < content.length) {
    const end = textEnd(content, i);
    if (end === -1) return -1;
    if (end === i) {
      depth += GROUP_STEP.get(content[i]) ?? 0;
      if (depth === 0) return i;
    }
    i = end + 1;
  }
  return -1;
}

/**
 * Index of the last character of the piece of a type that starts at `at`: a
 * bracketed group, a string, a comment or the arrow of a function type, each
 * read as a whole. -1 for what no type holds outside a group: a closing bracket, a
 * spread, `??` or `?.`.
 */
function typePieceEnd(content: string, at: number): number {
  const ch = content[at];
  if (OPENING.has(ch)) return groupEnd(content, at);
  if (ch === '=' && content[at + 1] === '>') return at + 1;
  const spread = ch === '.' && content[at + 1] === '.';
  return spread || ch === '?' || CLOSING.has(ch) ? -1 : textEnd(content, at);
}

/**
 * Index of the `>` that closes the type arguments opened at `open`, or -1 when
 * that `<` compares. `x as Map<string, Row> | undefined` holds a comma that
 * separates no property. Two comparisons around a top-level comma have the key
 * of the next property between them, with its colon, or a spread: a type has
 * neither outside a group, a conditional type apart.
 */
function typeArgumentsEnd(content: string, open: number): number {
  let depth = 0;
  let conditionals = 0;
  let i = open;
  while (i < content.length) {
    const ch = content[i];
    depth += ANGLE_STEP.get(ch) ?? 0;
    if (ch === '>' && depth === 0) return i;
    if (ch === ':') conditionals -= 1;
    else if (ch === '?' && !'?.'.includes(content[i + 1])) conditionals += 1;
    else if (!ANGLE_STEP.has(ch)) i = typePieceEnd(content, i);
    if (i === -1 || conditionals < 0) return -1;
    i += 1;
  }
  return -1;
}

/** The character at `at`: both of its units when it lies outside the basic plane. */
function characterAt(content: string, at: number): string {
  return String.fromCodePoint(content.codePointAt(at) ?? 0);
}

/** The character that ends just before `end`, empty at the start of the content. */
function characterBefore(content: string, end: number): string {
  const pair = end > 1 && (content.codePointAt(end - 2) ?? 0) > 0xffff;
  return content.slice(pair ? end - 2 : end - 1, end);
}

/** Index after the identifier that starts at `start`. */
function identifierEnd(content: string, start: number): number {
  let end = start;
  let ch = characterAt(content, end);
  while (end < content.length && IDENTIFIER_PART.test(ch)) {
    end += ch.length;
    ch = characterAt(content, end);
  }
  return end;
}

/** A scan in progress over an object literal. */
interface ObjectScan {
  readonly content: string;
  readonly keys: string[];
  /**
   * What is open inside the object and not closed yet: `{` for a block, `o`
   * for an object literal, `[`, `(`, `c` for the parenthesis of an `if`,
   * `while`, `for` or `with` head, and `?` for a conditional waiting for its
   * colon.
   */
  readonly opened: string[];
  /** Whether the scan stands where a property starts, before its colon. */
  inKey: boolean;
  /** Index of the last significant character. */
  last: number;
  /** Index of the significant character before the word `last` is in. */
  beforeWord: number;
  /** The same for the word before that one, `for` in `for await`. */
  beforePreviousWord: number;
  /** What the last `)`, `}`, `:` and `/` were, when `last` is one of them. */
  afterControlHead: boolean;
  afterObjectLiteral: boolean;
  afterStatementColon: boolean;
  afterRegex: boolean;
}

/** Whether a word starts at `at`: a name character that no other one runs into. */
function startsWord(content: string, at: number): boolean {
  if (!IDENTIFIER_PART.test(characterAt(content, at))) return false;
  return !IDENTIFIER_PART.test(characterBefore(content, at));
}

/**
 * Whether the dot at `dot` ends a decimal number, `1. in x`, where any other
 * dot reaches a member: `a1.in`, `1.5.in`, `0x1f.in`, `1e3.in`.
 */
function isDecimalPoint(content: string, dot: number): boolean {
  let start = dot;
  while (start > 0 && /[\d_]/.test(content[start - 1])) start -= 1;
  const before = characterBefore(content, start);
  return start < dot && before !== '.' && !IDENTIFIER_PART.test(before);
}

/**
 * Whether a property name follows the significant character at `at`: the dot
 * of a member access, `a.in` or `a?.in`, or the `#` of a private name. The
 * last dot of a spread takes an expression, `...typeof x`.
 */
function namesProperty(content: string, at: number): boolean {
  if (content[at] === '#') return true;
  return content[at] === '.' && content[at - 1] !== '.' && !isDecimalPoint(content, at);
}

/**
 * The word that ends at `last`; empty for a property name. White space and
 * comments may stand between a name and the dot that reaches it, `stats . in`,
 * so the scan says what came before the word.
 */
function wordEndingAt(scan: ObjectScan): string {
  const { content, last } = scan;
  let start = last + 1;
  let before = characterBefore(content, start);
  while (before !== '' && IDENTIFIER_PART.test(before)) {
    start -= before.length;
    before = characterBefore(content, start);
  }
  return namesProperty(content, scan.beforeWord) ? '' : content.slice(start, last + 1);
}

/**
 * Whether a parenthesis after the last significant character opens the head
 * of an `if`, `while`, `for` or `with`. `await` heads one after the keyword
 * `for` only: `for await (const x of xs)`, against `await (p) / 2`, or
 * `x = o.for` with `await (p) / 2` on the next line.
 */
function opensControlHead(scan: ObjectScan): boolean {
  const word = wordEndingAt(scan);
  if (word !== 'await') return CONTROL_KEYWORDS.has(word);
  const previous = { ...scan, last: scan.beforeWord, beforeWord: scan.beforePreviousWord };
  return wordEndingAt(previous) === 'for';
}

/**
 * Whether a slash opens a regular expression after the last significant
 * character. After an operand it divides: a name, a number, a literal, an
 * object literal, a closing bracket, `x++`. After an operator, an opening
 * bracket, a block, the head of an `if` or a word such as `return`, no operand
 * is there to divide.
 */
function regexMayFollow(scan: ObjectScan): boolean {
  const { content, last } = scan;
  const previous = content[last];
  // `if (ready) /x/.test(name)`, against `(a + b) / 2`.
  if (previous === ')') return scan.afterControlHead;
  if (previous === '}') return !scan.afterObjectLiteral;
  // The slash that closed a regular expression, against the one that divides.
  if (previous === '/') return !scan.afterRegex;
  if ((previous === '+' || previous === '-') && content[last - 1] === previous) return false;
  if (BEFORE_REGEX.has(previous)) return true;
  const word = wordEndingAt(scan);
  // `of` is a word of its own in the head of a `for` only.
  return EXPRESSION_KEYWORDS.has(word) || (word === 'of' && scan.opened.at(-1) === 'c');
}

/**
 * Whether the brace after the last significant character opens an object
 * literal. It does where an operand is expected. It opens a block at the start
 * of a statement, after a parameter list or a head, after `=>` and after
 * `else` or `do`.
 */
function objectMayOpen(scan: ObjectScan): boolean {
  const { content, last } = scan;
  const previous = content[last];
  if (previous === ':') return !scan.afterStatementColon;
  if (previous === '>') return content[last - 1] !== '=';
  // A template substitution, `${`, holds an expression.
  if (previous === '{') return content[last - 1] === '$';
  if (previous === '}' || previous === ';') return false;
  if (BEFORE_REGEX.has(previous)) return true;
  const word = wordEndingAt(scan);
  return EXPRESSION_KEYWORDS.has(word) && !BLOCK_KEYWORDS.has(word);
}

/**
 * Closes the nearest of `kinds` still open, with whatever is open above it,
 * and returns it. A parenthesis or a square bracket is looked for in its own
 * block only, so one that text the scan cannot read leaves behind closes
 * nothing.
 */
function closeNearest(opened: string[], kinds: string): string | undefined {
  for (let i = opened.length - 1; i >= 0; i -= 1) {
    const entry = opened[i];
    if (kinds.includes(entry)) {
      opened.length = i;
      return entry;
    }
    if (BRACES.includes(entry)) return undefined;
  }
  return undefined;
}

/** Opens or closes a bracket inside the object. */
function bracketToken(scan: ObjectScan, ch: string): void {
  const { opened } = scan;
  if (ch === '{') {
    opened.push(objectMayOpen(scan) ? 'o' : '{');
  } else if (ch === '[') {
    opened.push(ch);
  } else if (ch === '(') {
    opened.push(opensControlHead(scan) ? 'c' : '(');
  } else if (ch === ')') {
    scan.afterControlHead = closeNearest(opened, '(c') === 'c';
  } else if (ch === ']') {
    closeNearest(opened, '[');
  } else {
    scan.afterObjectLiteral = closeNearest(opened, BRACES) === 'o';
  }
}

/**
 * Reads a question mark and returns the index of its last character. `?.` and
 * `??` are operators of their own; any other one opens a conditional.
 */
function questionToken(scan: ObjectScan, at: number): number {
  const { content } = scan;
  if (content[at + 1] === '?') return at + 1;
  const chained = content[at + 1] === '.' && !/\d/.test(content[at + 2] ?? '');
  if (!chained) scan.opened.push('?');
  return at;
}

/** Reads a colon: the end of a conditional, of a key, or of a `case` or a label. */
function colonToken(scan: ObjectScan): void {
  const top = scan.opened.at(-1);
  if (top === '?') scan.opened.pop();
  else if (top === undefined) scan.inKey = false;
  scan.afterStatementColon = top === '{';
}

/** Reads the string at `at`, a key when a colon follows it at the top level. */
function stringToken(scan: ObjectScan, at: number): number {
  const { content } = scan;
  const end = stringEnd(content, at);
  if (end === -1) return content.length;
  if (scan.opened.length === 0 && nextSignificant(content, end + 1) === ':') {
    scan.keys.push(content.slice(at + 1, end));
  }
  return end;
}

/** Reads a top-level token: the comma, the dots of a spread, type arguments or the key of a property. */
function propertyToken(scan: ObjectScan, at: number): number {
  const { content } = scan;
  const ch = content[at];
  if (ch === ',') {
    scan.inKey = true;
  } else if (ch === '.') {
    // A spread is all expression.
    scan.inKey = false;
  } else if (ch === '<') {
    const end = typeArgumentsEnd(content, at);
    if (end !== -1) return end;
  } else if (scan.inKey && IDENTIFIER_PART.test(characterAt(content, at))) {
    // A number is read whole, so that `1e3: x` leaves no `e3`, and names no key.
    const end = identifierEnd(content, at);
    const next = nextSignificant(content, end);
    const starts = IDENTIFIER_START.test(characterAt(content, at));
    const named = starts && (next === ':' || next === ',' || next === '}');
    if (named) scan.keys.push(content.slice(at, end));
    return end - 1;
  }
  return at;
}

/** Reads the token that starts at `at` and returns the index of its last character. */
function tokenEnd(scan: ObjectScan, at: number): number {
  const { content } = scan;
  const ch = content[at];
  if (ch === '"' || ch === "'" || ch === '`') return stringToken(scan, at);
  if (ch === '/') {
    const end = regexMayFollow(scan) ? regexEnd(content, at) : -1;
    scan.afterRegex = end !== -1;
    return end === -1 ? at : end;
  }
  if (ch === '?') return questionToken(scan, at);
  if (ch === ':') colonToken(scan);
  else if (BRACKETS.has(ch)) bracketToken(scan, ch);
  else if (scan.opened.length === 0) return propertyToken(scan, at);
  return at;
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
    beforeWord: open,
    beforePreviousWord: open,
    afterControlHead: false,
    afterObjectLiteral: false,
    afterStatementColon: false,
    afterRegex: false,
  };
  let at = open + 1;
  while (at < content.length) {
    const trivia = triviaEnd(content, at);
    if (trivia !== -1) {
      at = trivia + 1;
    } else if (content[at] === '}' && !scan.opened.some((entry) => BRACES.includes(entry))) {
      return { keys: scan.keys, close: at };
    } else {
      if (startsWord(content, at)) {
        scan.beforePreviousWord = scan.beforeWord;
        scan.beforeWord = scan.last;
      }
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
