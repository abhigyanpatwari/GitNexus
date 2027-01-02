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
import { compareCodeUnits } from '../../src/lib/utils.js';

const ROOT = join(__dirname, '../..');
const BENCH = join(ROOT, 'bench/lexical-binding-provenance');
const { harnessModules, measuredSources, runtimeSpecifiers } = createRequire(import.meta.url)(
  join(BENCH, 'sources.cjs'),
) as {
  harnessModules: (root: string) => Record<string, string>;
  measuredSources: (root: string) => string[];
  runtimeSpecifiers: (source: string) => string[];
};
const hashed = new Set(measuredSources(ROOT));
const MEASURE = readFileSync(join(BENCH, 'measure.cjs'), 'utf8');

/** The `from '…'` specifier of each import or export statement that is not type-only. */
function statementSpecifiers(source: string): string[] {
  return source
    .split(/\n(?=import |export )/)
    .filter(
      (statement) => !statement.startsWith('import type ') && !statement.startsWith('export type '),
    )
    .flatMap((statement) => {
      const open = statement.indexOf("from '");
      const close = open < 0 ? -1 : statement.indexOf("'", open + 6);
      return close < 0 ? [] : [statement.slice(open + 6, close)];
    });
}

/** The specifier of each `import('…')` call. */
function dynamicSpecifiers(source: string): string[] {
  return source
    .split("import('")
    .slice(1)
    .map((rest) => rest.slice(0, rest.indexOf("'")));
}

/** What a file imports at run time, read apart from the code under test: relative modules, and
 * the entry of each package this repository holds (a sibling directory with a `package.json`). */
function runtimeImports(file: string): string[] {
  const source = readFileSync(join(ROOT, file), 'utf8');
  const specifiers = [...statementSpecifiers(source), ...dynamicSpecifiers(source)];
  return specifiers.flatMap((specifier) => {
    if (specifier.startsWith('.')) {
      return [normalize(join(dirname(file), specifier)).replace(/\.js$/, '.ts')];
    }
    const name = specifier.split('/')[0];
    return existsInRepository(`../${name}/package.json`) && name === specifier
      ? [`../${name}/src/index.ts`]
      : [];
  });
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
      'src/core/ingestion/languages/typescript/framework-constant-paths.ts',
      'src/core/ingestion/languages/typescript/js-const-operands.ts',
      'src/core/ingestion/route-extractors/route-path.ts',
      'src/core/ingestion/route-extractors/lexical-bindings.ts',
      '../gitnexus-shared/src/scope-resolution/name-claims.ts',
      '../gitnexus-shared/src/scope-resolution/partition-point.ts',
      '../gitnexus-shared/src/scope-resolution/scope-tree.ts',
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

  it('hashes the entry of every workspace package a hashed file imports by name', () => {
    const entries = new Set(
      [...hashed]
        .filter((file) => file !== 'src/core/ingestion/pipeline-phases/routes.ts')
        .flatMap((file) => runtimeImports(file))
        .filter((imported) => imported.startsWith('../') && imported.endsWith('/src/index.ts')),
    );
    expect([...entries]).toContain('../gitnexus-shared/src/index.ts');
    expect([...entries].filter((entry) => !hashed.has(entry))).toEqual([]);
    expect(hashed.has('../gitnexus-shared/src/scope-resolution/name-claims.ts')).toBe(true);
    expect([...hashed].some((file) => file.includes('node_modules'))).toBe(false);
  });

  it.each([
    ["import a from './a.js';", ['./a.js']],
    ["import type { A } from './a.js';", []],
    ["export type { A } from './a.js';", []],
    ["import { type A, b } from './a.js';", ['./a.js']],
    ["import {\n  a,\n} from './a.js';\nimport type {\n  B,\n} from './b.js';", ['./a.js']],
    ["export * from './a.js';\nexport { c } from 'pkg';", ['./a.js', 'pkg']],
    ["const lazy = await import('./a.js');", ['./a.js']],
  ])('reads the run-time specifiers of %j', (source, expected) => {
    expect(runtimeSpecifiers(source).sort(compareCodeUnits)).toEqual(expected);
  });

  it('reads a long hostile source in bounded time', () => {
    const source = `import ${'from '.repeat(20000)}\n${"import a from './a.js'\n".repeat(2000)}`;
    const start = Date.now();
    expect(runtimeSpecifiers(source).length).toBeGreaterThan(1000);
    expect(Date.now() - start).toBeLessThan(2000);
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
