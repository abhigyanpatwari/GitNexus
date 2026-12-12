/**
 * Which `$name` parameters a caller's Cypher statement names but its `params`
 * lack. The engine reports such a statement only at run time, with an error
 * that names no exception category, so the cypher tool checks the text first
 * to tell the caller's mistake from an engine failure.
 */

// A Cypher identifier, as the engine reads it: a Unicode identifier start or a
// connector, then identifier characters or currency signs, so `$a$b` names `a$b`.
const PARAMETER_NAME = /^[\p{ID_Start}\p{Pc}][\p{ID_Continue}\p{Sc}]*/u;
// The engine also takes a decimal integer as a name: `$1` is the parameter `1`.
const NUMBERED_PARAMETER = /^(?:0|[1-9]\d*)/;

/** Index of the quote that closes the literal opened at `open`, or -1. */
function closingQuote(text: string, open: number): number {
  const quote = text[open];
  for (let i = open + 1; i < text.length; i++) {
    if (quote !== '`' && text[i] === '\\') {
      i++;
    } else if (text[i] === quote) {
      // A doubled backtick is an escaped backtick inside a quoted name.
      if (quote === '`' && text[i + 1] === '`') i++;
      else return i;
    }
  }
  return -1;
}

/**
 * Where the string literal, quoted name or comment starting at `i` ends (the
 * index just past it), -1 when it is unterminated, or undefined when none
 * starts at `i`.
 */
function skippedTo(statement: string, i: number): number | undefined {
  const c = statement[i];
  if (c === "'" || c === '"' || c === '`') {
    const end = closingQuote(statement, i);
    return end < 0 ? -1 : end + 1;
  }
  if (statement.startsWith('//', i)) {
    const end = statement.indexOf('\n', i);
    return end < 0 ? statement.length : end + 1;
  }
  if (statement.startsWith('/*', i)) {
    const end = statement.indexOf('*/', i + 2);
    return end < 0 ? -1 : end + 2;
  }
  return undefined;
}

/**
 * The name of the parameter the `$` at `i` refers to, as the engine keys it:
 * a quoted name keeps its backticks. Empty when the `$` is followed by no name,
 * undefined when a quoted name is unterminated.
 */
function parameterAt(statement: string, i: number): string | undefined {
  if (statement[i + 1] === '`') {
    const end = closingQuote(statement, i + 1);
    return end < 0 ? undefined : statement.slice(i + 1, end + 1);
  }
  const rest = statement.slice(i + 1);
  return (PARAMETER_NAME.exec(rest) ?? NUMBERED_PARAMETER.exec(rest))?.[0] ?? '';
}

/**
 * The parameter names `statement` refers to, skipping string literals, quoted
 * names and comments, or undefined when an unterminated literal or comment
 * leaves it unreadable. A `$` followed by no name refers to nothing.
 */
function referencedParameters(statement: string): Set<string> | undefined {
  const names = new Set<string>();
  let i = 0;
  while (i < statement.length) {
    const skipped = skippedTo(statement, i);
    if (skipped !== undefined) {
      if (skipped < 0) return undefined;
      i = skipped;
    } else if (statement[i] === '$') {
      const name = parameterAt(statement, i);
      if (name === undefined) return undefined;
      if (name) names.add(name);
      i += 1 + name.length;
    } else {
      i++;
    }
  }
  return names;
}

/**
 * The parameters `statement` names that `params` does not supply, in order of
 * first use. Empty when it names none, when all are supplied, or when an
 * unterminated literal or comment leaves the statement unreadable.
 */
export function missingCypherParameters(
  statement: string,
  params: Readonly<Record<string, unknown>>,
): string[] {
  const referenced = referencedParameters(statement);
  if (!referenced) return [];
  return [...referenced].filter((name) => !Object.hasOwn(params, name));
}
