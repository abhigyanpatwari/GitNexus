/**
 * Differential check of the template scanner against the JavaScript grammar. Node compiles each
 * generated template (it is valid JavaScript or it is skipped) and tree-sitter-javascript gives
 * the true extent of its first substitution. The scanner may decline a text it cannot delimit
 * (-1), but it must never return an end the grammar does not give.
 */
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import Parser from 'tree-sitter';
import JavaScript from 'tree-sitter-javascript';
import { templateSubstitutionEnd } from '../../src/core/ingestion/route-extractors/route-path.js';

const CONTEXTUAL = ['of', 'yield', 'await', 'async', 'let', 'static', 'get', 'set', 'as', 'from'];
const KEYWORDS = ['of', 'in', 'return', 'typeof', 'new', 'delete', 'void', 'throw', 'case', 'do'];
// Whitespace, comments and line terminators that can lie between an operand and a slash.
const GAPS = [' ', '\n', ' /* x */ ', ' /* \n */ ', ' // c\n', ' '];
// Names with a character beyond the Basic Multilingual Plane, one that starts like a keyword.
const ASTRAL = [
  '\u{10400}return',
  '\u{10400}in',
  'a\u{10400}',
  '\u{1D7D8}of',
  'x\u{10428}\u{10400}',
];
const ATOMS = [
  'a',
  '1',
  '"}"',
  "'{'",
  '`x}`',
  '`${a}}`',
  '/}/',
  '/[}]/',
  '/a\\/}/',
  'a /* } */',
  'a // }\n',
  '/* { */ a',
];
const TAILS = ['/users', '/a/b}', '/x/}/y', '}/', '/a/${id}/b', '/q/', '/a}/b/c'];

type Pick = <T>(items: readonly T[]) => T;
type Shape = (inner: () => string, pick: Pick) => string;

const SHAPES: readonly Shape[] = [
  (e) => `(${e()})`,
  (e) => `${e()} / ${e()}`,
  (e) => `${e()} + ${e()}`,
  (e) => `({a: ${e()}}).a`,
  (e) => `(() => { return ${e()} })()`,
  (e) => `(() => { if (a) ${e()}; return 1 })()`,
  (e) => `typeof ${e()}`,
  (e) => `void ${e()}`,
  (e) => `(() => { try { throw ${e()} } catch (x) { return x } })()`,
  (e) => `(function* () { yield ${e()} })().next().value`,
  (e) => `(async () => { await ${e()} })()`,
  () => '(() => { let n = 1; return n++ / 2 })()',
  (e) => `(() => { let n = 1; return n-- / 2 + ${e()} })()`,
  (e) => `a.in / 2 + ${e()}`,
  (e) => `[${e()}][0]`,
  (e) => `${e()} ? ${e()} : ${e()}`,
  () => '(() => { if (a) /}/.test(a); else /{/.test(a); return 1 })()',
  () => '(() => { do /}/.test(a); while (0); return 1 })()',
  () => '(() => { switch (a) { case /}/.source: return 1 } })()',
  (e) => `(${e()}) / ${e()}`,
  (e) => `[${e()}] / ${e()}`,
  () => "(() => { for (const m of /}/.exec('}') ?? []) {} return 1 })()",
  (e, pick) => `(() => { var ${pick(CONTEXTUAL)} = 1; return ${pick(CONTEXTUAL)} / 2 + ${e()} })()`,
  (e, pick) =>
    `(() => { for (;;) { ${pick(['break', 'continue', 'debugger'])}\n/}/.test(a); } return ${e()} })()`,
  (e, pick) => {
    const name = pick(ASTRAL);
    return `(() => { var ${name} = 1; return ${name}${pick(GAPS)}/ 2 + ${e()} })()`;
  },
  (e) => `(() => { var a = 0; a\n++/}/.lastIndex; return ${e()} })()`,
  (e) => `(function* () { yield\n/}/.source; return ${e()} })().next().value`,
  (e, pick) => `(new (class { #in = 1; m() { return this.#in${pick(GAPS)}/ 2 + ${e()} } })).m()`,
  () => `[.../}/.exec('}')]`,
  (e) => String.raw`(() => { var int = 1; return int / 2 + ${e()} })()`,
  (e, pick) => String.raw`(() => { var \u{62} = 1; return \u{62}${pick(GAPS)}/ 2 + ${e()} })()`,
  () => '(class extends /}/.constructor {})',
  (e, pick) => `${pick(['5.', '.5', '5'])}${pick(GAPS)}/ ${e()}`,
  (e, pick) => `(() => { var a = 1; return a${pick(GAPS)}/ ${e()} })()`,
  (e, pick) => `(async () => { var ${pick(CONTEXTUAL)} = 1; return (await ${e()}) / 2 })()`,
  (e, pick) => `(() => { return ${pick(GAPS)}/}/.test(a) })()`,
  (e, pick) =>
    `(() => { var o = { ${pick(KEYWORDS)}: 1 }; return o.${pick(KEYWORDS)}${pick(GAPS)}/ 2 + ${e()} })()`,
  (e, pick) => `((a) => a${pick(GAPS)}/ ${e()})(1)`,
];

/** A xorshift generator, so a failing text is the same on every run. */
function generator(seed: number): { next: (bound: number) => number; pick: Pick } {
  let state = seed;
  const next = (bound: number): number => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % bound;
  };
  return { next, pick: (items) => items[next(items.length)] };
}

const parser = new Parser();
parser.setLanguage(JavaScript);

/** The first substitution of the tree in source order. */
function firstSubstitution(node: Parser.SyntaxNode): Parser.SyntaxNode | undefined {
  if (node.type === 'template_substitution') return node;
  for (const child of node.children) {
    const found = firstSubstitution(child);
    if (found) return found;
  }
  return undefined;
}

/** Index, in `body`, of the `}` that closes its first substitution, or null when it is not valid JavaScript. */
function grammarEnd(body: string): number | null {
  const source = '`' + body + '`';
  try {
    new vm.Script(source);
  } catch {
    return null;
  }
  const tree = parser.parse(source);
  if (tree.rootNode.hasError) return null;
  const substitution = firstSubstitution(tree.rootNode);
  return substitution ? substitution.endIndex - 2 : null;
}

describe('the template scanner against the JavaScript grammar', () => {
  it('never returns an end the grammar does not give', () => {
    const { next, pick } = generator(7);
    const expression = (depth: number): string =>
      depth <= 0 ? pick(ATOMS) : pick(SHAPES)(() => expression(depth - 1), pick);
    const wrong: string[] = [];
    let valid = 0;
    let decided = 0;
    for (let round = 0; round < 6000; round++) {
      const body = '${' + expression(1 + next(3)) + '}' + pick(TAILS);
      const truth = grammarEnd(body);
      if (truth === null) continue;
      valid++;
      const got = templateSubstitutionEnd(body, 1);
      if (got === truth) decided++;
      else if (got !== -1) wrong.push(JSON.stringify({ body, truth, got }));
    }
    expect(wrong).toEqual([]);
    // The generator reaches valid templates the scanner delimits as well as ones it declines.
    expect(valid).toBeGreaterThan(3000);
    expect(decided).toBeGreaterThan(1000);
  });
});
