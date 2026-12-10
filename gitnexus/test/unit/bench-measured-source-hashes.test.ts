/**
 * The lexical-binding benchmark names the sources of a report by hash. The list is derived from
 * the modules the harness loads (the operations inside the timed region and the provider that
 * builds their inputs before the clock starts) and what those import at run time, so a file whose
 * change can move a measured number cannot be left out by a stale list.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, normalize } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../..');
const BENCH = join(ROOT, 'bench/lexical-binding-provenance');
const { harnessModules, measuredSources } = createRequire(import.meta.url)(
  join(BENCH, 'sources.cjs'),
) as {
  harnessModules: (root: string) => Record<string, string>;
  measuredSources: (root: string) => string[];
};
const hashed = new Set(measuredSources(ROOT));
const MEASURE = readFileSync(join(BENCH, 'measure.cjs'), 'utf8');

/** Relative modules a file imports at run time, read apart from the code under test. */
function runtimeImports(file: string): string[] {
  const source = readFileSync(join(ROOT, file), 'utf8');
  const specifiers = [
    ...source.matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+'(\.[^']+)'/gm),
    ...source.matchAll(/\bimport\(\s*'(\.[^']+)'\s*\)/g),
  ].map((match) => match[1]);
  return specifiers.map((specifier) =>
    normalize(join(dirname(file), specifier)).replace(/\.js$/, '.ts'),
  );
}

describe('the sources the lexical-binding benchmark hashes', () => {
  it.each(Object.entries(harnessModules(ROOT)))('hashes the %s module, %s', (_role, file) => {
    expect(hashed.has(file)).toBe(true);
  });

  it('hashes the TypeScript provider that builds the timed inputs, and what the timed code calls', () => {
    for (const file of [
      'src/core/ingestion/languages/typescript.ts',
      'src/core/ingestion/scope-extractor-bridge.ts',
      'src/core/ingestion/languages/typescript/captures.ts',
      'src/core/ingestion/languages/typescript/js-const-resolver.ts',
      'src/core/ingestion/route-extractors/route-path.ts',
      'src/core/ingestion/route-extractors/lexical-bindings.ts',
      '../gitnexus-shared/src/scope-resolution/name-claims.ts',
    ]) {
      expect(hashed.has(file), file).toBe(true);
    }
  });

  it('hashes every module that a hashed module imports at run time', () => {
    const missing = [...hashed]
      .filter((file) => file !== 'src/core/ingestion/pipeline-phases/routes.ts')
      .flatMap((file) => runtimeImports(file))
      .filter((imported) => !hashed.has(imported) && existsInRepository(imported));
    expect([...new Set(missing)]).toEqual([]);
  });

  it('loads no module outside the list the hashes are derived from', () => {
    // A module the harness brought in by its own path would run without being hashed.
    expect(MEASURE).not.toMatch(/\bload\(\s*['"`]/);
    expect(MEASURE.match(/pathToFileURL\(/g)).toHaveLength(1);
  });
});

function existsInRepository(file: string): boolean {
  try {
    readFileSync(join(ROOT, file));
    return true;
  } catch {
    return false;
  }
}
