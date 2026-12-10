/**
 * The lexical-binding benchmark records a hash of every source file it measures, so a report says
 * which code produced its numbers. A module the measured code imports for its semantics, such as
 * the constant resolver the framework provider calls, must be in that list or a change to it moves
 * the measurements without moving a hash.
 */
import { readFileSync } from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../..');
const MEASURE = readFileSync(join(ROOT, 'bench/lexical-binding-provenance/measure.cjs'), 'utf8');
/** The quoted `core/…` paths a statement of measure.cjs names, as repository paths. */
const sourcePaths = (text: string): string[] =>
  [...text.matchAll(/'((?:src\/)?core\/[^']+\.ts)'/g)].map((match) =>
    match[1].startsWith('src/') ? match[1] : `src/${match[1]}`,
  );
/** The statement that declares `const name = …;`, or an empty one. */
const declared = (name: string): string =>
  new RegExp(`const ${name} =[^;]*;`).exec(MEASURE)?.[0] ?? '';
/** The paths a list entry names, directly or through the constants it interpolates or tests. */
const pathsOf = (text: string, depth = 0): string[] => [
  ...sourcePaths(text),
  ...(depth > 1
    ? []
    : [...text.matchAll(/\b[A-Za-z]\w+\b/g)].flatMap((word) =>
        pathsOf(declared(word[0]), depth + 1),
      )),
];
const listStart = MEASURE.indexOf('const files = [');
const hashed = new Set(
  [
    ...MEASURE.slice(listStart, MEASURE.indexOf('];', listStart)).matchAll(/'[^']*'|`[^`]*`/g),
  ].flatMap(([entry]) => pathsOf(entry)),
);

// The modules the arms call: the framework provider and resolver, the wrapper extractor, and the
// lexical bindings they share. `routes.ts` and the provider barrel are not among them.
const MEASURED = [
  'src/core/ingestion/languages/typescript/framework-constant-paths.ts',
  'src/core/ingestion/route-extractors/framework-route-facts.ts',
  'src/core/ingestion/route-extractors/framework-route-resolver.ts',
  'src/core/ingestion/languages/typescript/fetch-wrapper.ts',
  'src/core/ingestion/route-extractors/lexical-bindings.ts',
];

/** Relative modules a file imports at run time (type-only imports are erased). */
function runtimeImports(file: string): string[] {
  const source = readFileSync(join(ROOT, file), 'utf8');
  return [...source.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+'(\.[^']+)'/gm)].map(
    (match) =>
      relative(ROOT, normalize(join(dirname(join(ROOT, file)), match[1]))).replace(/\.js$/, '.ts'),
  );
}

describe('the sources the lexical-binding benchmark hashes', () => {
  it.each(MEASURED)('hash every module that %s imports at run time', (file) => {
    expect(hashed.has(file)).toBe(true);
    const missing = runtimeImports(file).filter((imported) => !hashed.has(imported));
    expect(missing).toEqual([]);
  });
});
