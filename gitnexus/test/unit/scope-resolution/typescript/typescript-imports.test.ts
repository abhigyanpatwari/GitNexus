/**
 * Unit 2 coverage for the TypeScript import interpreter + target resolver.
 *
 * Asserts the ParsedImport shape for every TS import/export flavor and
 * checks the resolver adapter's single-target behavior against a small
 * set of fake file paths (with and without tsconfig path aliases).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import { emitJsScopeCaptures } from '../../../../src/core/ingestion/languages/javascript/captures.js';
import { boundNames } from '../../../../src/core/ingestion/languages/typescript/write-paths.js';
import { emitTsScopeCaptures } from '../../../../src/core/ingestion/languages/typescript/captures.js';
import { splitImportStatement } from '../../../../src/core/ingestion/languages/typescript/import-decomposer.js';
import { interpretTsImport } from '../../../../src/core/ingestion/languages/typescript/interpret.js';
import {
  resolveTsImportTarget,
  type TsResolveContext,
} from '../../../../src/core/ingestion/languages/typescript/import-target.js';
import * as importResolverUtils from '../../../../src/core/ingestion/utils/suffix-index.js';
import { canonicalModuleExportName } from '../../../../src/core/ingestion/utils/ecmascript-literals.js';
import { typescriptScopeResolver } from '../../../../src/core/ingestion/languages/typescript/scope-resolver.js';
import type { SyntaxNode } from '../../../../src/core/ingestion/utils/ast-helpers.js';
import type { ParsedImport, WorkspaceIndex } from 'gitnexus-shared';

function importsFor(src: string): ParsedImport[] {
  const matches = emitTsScopeCaptures(src, 'test.ts');
  return matches
    .filter((m) => m['@import.statement'] !== undefined)
    .map((m) => interpretTsImport(m))
    .filter((p): p is ParsedImport => p !== null);
}

function mockNode(
  type: string,
  text: string,
  fields: Record<string, SyntaxNode | null> = {},
  children: readonly SyntaxNode[] = [],
  startIndex = 0,
): SyntaxNode {
  return {
    type,
    text,
    startIndex,
    startPosition: { row: 0, column: startIndex },
    endPosition: { row: 0, column: startIndex + text.length },
    namedChildren: children,
    get namedChildCount() {
      return children.length;
    },
    namedChild: (index: number) => children[index] ?? null,
    childForFieldName: (name: string) => fields[name] ?? null,
  } as unknown as SyntaxNode;
}

it('reads deeply nested binding patterns in order, skipping property keys and defaults', () => {
  const first = mockNode('identifier', 'first');
  const last = mockNode('identifier', 'last');
  const ignored = mockNode('identifier', 'ignored');
  const value = mockNode('assignment_pattern', '', { left: first, right: ignored });
  const pair = mockNode('pair_pattern', '', { key: ignored, value });
  let pattern = mockNode('object_pattern', '', {}, [pair]);
  for (let i = 0; i < 12_000; i++) pattern = mockNode('array_pattern', '', {}, [pattern]);
  const parameters = mockNode('formal_parameters', '', {}, [pattern, last]);
  expect(boundNames(parameters).map((node) => node.text)).toEqual(['first', 'last']);
});

describe('interpretTsImport — static imports', () => {
  it.each([
    ['sample.js', emitJsScopeCaptures],
    ['sample.ts', emitTsScopeCaptures],
    ['sample.tsx', emitTsScopeCaptures],
  ] as const)(
    'keeps multiline import attributes on their source statements in %s',
    (file, emit) => {
      const first = "import * as ns from './left'\r\n  with { type: 'json' };";
      const second = "import './right'\nwith {};";
      const matches = emit([first, second].join('\n'), file);
      expect(matches.flatMap((match) => match['@import.statement'] ?? [])).toMatchObject([
        { text: first, range: { startLine: 1, endLine: 2 } },
        { text: second, range: { startLine: 3, endLine: 4 } },
      ]);
    },
  );

  it.each([
    ['sample.js', emitJsScopeCaptures],
    ['sample.ts', emitTsScopeCaptures],
    ['sample.tsx', emitTsScopeCaptures],
  ] as const)('keeps comments before import attributes in %s', (file, emit) => {
    const source = "import data from './data.json'";
    const suffix = "with { type: 'json' };";
    for (const gap of ['\n/* note */ ', ' // note\n', '/*\n*/ ', ' /* a */\r\n/* b */ ']) {
      const text = source + gap + suffix;
      const match = emit(text, file).find((m) => m['@import.statement']);
      expect(match?.['@import.statement']?.text).toBe(text);
      expect(match?.['@import.data']).toBeDefined();
    }
    const ended = emit(source + ';\n/* note */ ' + suffix, file).find(
      (m) => m['@import.statement'],
    );
    expect(ended?.['@import.statement']?.text).toBe(source + ';');
    expect(ended?.['@import.data']).toBeUndefined();
  });

  it('retains the loader when the grammar attaches a comment to the import source', () => {
    const bindings = importsFor(`import type { A as B } from './types' // note
      with { 'resolution-mode': 'require' };`);
    expect(bindings).toMatchObject([{ localName: 'B', importedName: 'A', loader: 'require' }]);
  });

  it('keeps a resolution-mode override across a line break before with', () => {
    const bindings = importsFor(`import type { A as B } from './types'
      with { 'resolution-mode': 'require' };`);
    expect(bindings).toMatchObject([
      {
        localName: 'B',
        importedName: 'A',
        targetRaw: './types',
        typeOnly: true,
        loader: 'require',
      },
    ]);
  });

  it.each(["a: 'one', '\\u0061': 'two'", 'type: value', '...options'])(
    'does not attach invalid multiline import attributes (%s)',
    (attributes) => {
      const statement = "import './source'";
      const matches = emitTsScopeCaptures(`${statement}\nwith { ${attributes} };`, 'sample.ts');
      expect(matches.find((m) => m['@import.statement'])?.['@import.statement']?.text).toBe(
        statement,
      );
    },
  );

  it('applies a resolution-mode attribute to each binding of an import type clause', () => {
    const bindings = importsFor(`
      import type { X, Y as Z } from "m" with { /* mode */ "resolution-mode": "require", };
      import type * as T from "m" with { 'resolution-mode': 'import' };
      import type D from "m" with { "resolution-mode": "re\\u0071uire" };
      export type { T as NS };
    `);
    expect(bindings).toMatchObject([
      { localName: 'X', typeOnly: true, loader: 'require' },
      { localName: 'Z', typeOnly: true, loader: 'require' },
      { localName: 'T', typeOnly: true, loader: 'import' },
      { localName: 'NS', exportsOnly: true, typeOnly: true, loader: 'import' },
      { localName: 'D', typeOnly: true, loader: 'require' },
    ]);
  });

  it('rejects loader overrides on value imports and malformed type attributes', () => {
    const bindings = importsFor(`
      import { type X } from "m" with { "resolution-mode": "require" };
      import { Y } from "m" with { "resolution-mode": "require" };
      import type { A } from "m" with { "resolution-mode": "unknown" };
      import type { B } from "m" with { "resolution-mode": "import", type: "json" };
      import type { C } from "m" with { "resolution-mode": "require", "resolution-mode": "import" };
    `);
    expect(bindings).toHaveLength(5);
    for (const binding of bindings) expect(binding).not.toHaveProperty('loader');
  });

  it('rejects malformed and out-of-range escapes in quoted module names', () => {
    expect([
      canonicalModuleExportName('"\\u{}"'),
      canonicalModuleExportName('"\\u{0g}"'),
      canonicalModuleExportName('"\\u{0110000}"'),
    ]).toEqual([null, null, null]);
  });

  it('named: `import { X } from "./a"`', () => {
    const [imp, ...rest] = importsFor('import { X } from "./a";');
    expect(rest).toHaveLength(0);
    expect(imp).toEqual({
      kind: 'named',
      localName: 'X',
      importedName: 'X',
      targetRaw: './a',
    });
  });

  it('aliased named: `import { X as Y } from "./a"`', () => {
    const [imp] = importsFor('import { X as Y } from "./a";');
    expect(imp).toEqual({
      kind: 'alias',
      localName: 'Y',
      importedName: 'X',
      alias: 'Y',
      targetRaw: './a',
    });
  });

  it('default: `import D from "./a"` maps to alias on the module default export', () => {
    const [imp] = importsFor('import D from "./a";');
    expect(imp).toEqual({
      kind: 'alias',
      localName: 'D',
      importedName: 'default',
      alias: 'D',
      targetRaw: './a',
    });
  });

  it('namespace: `import * as N from "./a"`', () => {
    const [imp] = importsFor('import * as N from "./a";');
    expect(imp).toEqual({
      kind: 'namespace',
      localName: 'N',
      importedName: './a',
      targetRaw: './a',
    });
  });

  it('type-only: `import type { X } from "./a"` folds into `named`, flagged erased', () => {
    const [imp] = importsFor('import type { X } from "./a";');
    expect(imp).toEqual({
      kind: 'named',
      localName: 'X',
      importedName: 'X',
      targetRaw: './a',
      typeOnly: true,
    });
  });

  it('per-specifier type-only: `import { type X, Y } from "./a"` gives 2 named', () => {
    const imps = importsFor('import { type X, Y } from "./a";');
    expect(imps).toHaveLength(2);
    const kinds = imps.map((i) => i.kind);
    expect(kinds).toEqual(['named', 'named']);
  });

  it('combined default + named + aliased in one statement emits 3 ParsedImports', () => {
    const imps = importsFor('import D, { X, Y as Z } from "./m";');
    expect(imps).toHaveLength(3);
    expect(imps.map((i) => i.kind)).toEqual(['alias', 'named', 'alias']);

    const def = imps.find((i) => 'localName' in i && i.localName === 'D');
    expect(def).toMatchObject({ importedName: 'default', targetRaw: './m' });

    const named = imps.find((i) => 'localName' in i && i.localName === 'X');
    expect(named).toMatchObject({
      kind: 'named',
      importedName: 'X',
      targetRaw: './m',
    });

    const aliased = imps.find((i) => 'localName' in i && i.localName === 'Z');
    expect(aliased).toMatchObject({
      kind: 'alias',
      importedName: 'Y',
      alias: 'Z',
      targetRaw: './m',
    });
  });

  it('combined default + namespace: `import D, * as N from "./m"` emits 2 imports', () => {
    const imps = importsFor('import D, * as N from "./m";');
    expect(imps).toHaveLength(2);

    const def = imps.find((i) => 'localName' in i && i.localName === 'D');
    expect(def?.kind).toBe('alias');
    expect((def as { importedName: string }).importedName).toBe('default');

    const ns = imps.find((i) => 'localName' in i && i.localName === 'N');
    expect(ns?.kind).toBe('namespace');
    expect((ns as { importedName: string }).importedName).toBe('./m');
  });

  it('side-effect: `import "./polyfill"` emits a side-effect ParsedImport (no local binding)', () => {
    const imps = importsFor('import "./polyfill";');
    expect(imps).toHaveLength(1);
    expect(imps[0]).toEqual({
      kind: 'side-effect',
      targetRaw: './polyfill',
    });
  });

  it('fails closed when an import specifier is missing its `name` field', () => {
    const source = mockNode('string', '"./m"');
    const alias = mockNode('identifier', 'Alias', {}, [], 12);
    const spec = mockNode('import_specifier', 'Missing as Alias', { alias }, [alias]);
    const named = mockNode('named_imports', '{ Missing as Alias }', {}, [spec]);
    const clause = mockNode('import_clause', '{ Missing as Alias }', {}, [named]);
    const stmt = mockNode(
      'import_statement',
      'import { Missing as Alias } from "./m";',
      { source },
      [clause, source],
    );

    expect(splitImportStatement(stmt)).toHaveLength(0);
  });

  it('preserves the module path as written (no quote stripping leftovers)', () => {
    const [imp] = importsFor("import X from '@scope/pkg';");
    expect(imp?.targetRaw).toBe('@scope/pkg');
  });
});

describe('interpretTsImport — re-exports', () => {
  it('reexport: `export { X } from "./a"`', () => {
    const [imp] = importsFor('export { X } from "./a";');
    expect(imp).toEqual({
      kind: 'reexport',
      exportsOnly: true,
      localName: 'X',
      importedName: 'X',
      targetRaw: './a',
    });
  });

  it('reexport-alias: `export { X as Y } from "./a"`', () => {
    const [imp] = importsFor('export { X as Y } from "./a";');
    expect(imp).toEqual({
      kind: 'reexport',
      exportsOnly: true,
      localName: 'Y',
      importedName: 'X',
      alias: 'Y',
      targetRaw: './a',
    });
  });

  it('wildcard: `export * from "./a"` emits kind=wildcard', () => {
    const [imp] = importsFor('export * from "./a";');
    expect(imp).toEqual({ kind: 'wildcard', targetRaw: './a', exportsOnly: true });
  });

  it('export-namespace: `export * as ns from "./a"` emits namespace', () => {
    const [imp] = importsFor('export * as ns from "./a";');
    expect(imp).toEqual({
      kind: 'namespace',
      exportsOnly: true,
      localName: 'ns',
      importedName: './a',
      targetRaw: './a',
    });
  });

  it('type-only re-export folds into `reexport`: `export type { X } from "./a"`', () => {
    const [imp] = importsFor('export type { X } from "./a";');
    expect(imp).toEqual({
      kind: 'reexport',
      exportsOnly: true,
      localName: 'X',
      importedName: 'X',
      targetRaw: './a',
      typeOnly: true,
    });
  });

  it('local `export { X }` (no `from`) is not an import', () => {
    const imps = importsFor('const X = 1; export { X };');
    expect(imps).toHaveLength(0);
  });

  it('fails closed when a re-export specifier is missing its `name` field', () => {
    const source = mockNode('string', '"./m"');
    const alias = mockNode('identifier', 'Alias', {}, [], 12);
    const spec = mockNode('export_specifier', 'Missing as Alias', { alias }, [alias]);
    const clause = mockNode('export_clause', '{ Missing as Alias }', {}, [spec]);
    const stmt = mockNode(
      'export_statement',
      'export { Missing as Alias } from "./m";',
      { source },
      [clause, source],
    );

    expect(splitImportStatement(stmt)).toHaveLength(0);
  });
});

describe('interpretTsImport — dynamic imports', () => {
  it('literal argument: `import("./m")` → dynamic-resolved (targetRaw is a literal path)', () => {
    const [imp] = importsFor('const p = import("./m");');
    expect(imp).toEqual({
      kind: 'dynamic-resolved',
      targetRaw: './m',
    });
  });

  it('non-literal argument: `import(expr)` stays dynamic-unresolved', () => {
    const [imp] = importsFor('const p = import(x);');
    expect(imp?.kind).toBe('dynamic-unresolved');
    expect((imp as { targetRaw: string | null }).targetRaw).toBe('x');
  });

  it('decodes string escapes and fixed templates without evaluating substitutions', () => {
    for (const literal of [
      "'./l\\u0069b.js'",
      '"./l\\x69b.js"',
      '`./lib.js`',
      '`./l\\u{69}b.js`',
    ]) {
      const [binding] = importsFor('const p = import(' + literal + ');');
      expect(binding).toEqual({ kind: 'dynamic-resolved', targetRaw: './lib.js' });
    }
    const [fixed] = importsFor('const p = import(`./\\${lib}.js`);');
    expect(fixed).toEqual({ kind: 'dynamic-resolved', targetRaw: './${lib}.js' });
    const [binding] = importsFor('const p = import(`./${lib}.js`);');
    expect(binding).toEqual({
      kind: 'dynamic-unresolved',
      localName: '',
      targetRaw: '`./${lib}.js`',
    });
  });

  it('templated argument keeps the source text for diagnostics', () => {
    const [imp] = importsFor('const p = import(`./m/${name}`);');
    expect(imp?.kind).toBe('dynamic-unresolved');
    expect((imp as { targetRaw: string | null }).targetRaw).toContain('name');
  });

  it('await + literal: `await import("./m")` → dynamic-resolved', () => {
    const [imp] = importsFor('async function f() { return await import("./m"); }');
    expect(imp).toEqual({
      kind: 'dynamic-resolved',
      targetRaw: './m',
    });
  });
});

/**
 * `ParsedImport.typeOnly` — the erasure fact, across every spelling.
 *
 * `tsc` deletes a type-only import outright: nothing referencing the source
 * module survives into the emitted JavaScript, so the pair cannot force a
 * module-initialization order. `check --cycles` is the consumer (see
 * `graph-bridge/imports-to-edges.ts`), and the fact is unrecoverable
 * downstream — the emitted `kind` is the same `named` / `alias` / `reexport` a
 * value import produces, and the statement sits at module top level like any
 * other. Only the `type` keyword says it, and only here can it be read.
 *
 * The keyword sits in a different place in each spelling, hence a case per
 * form rather than one representative: statement-level it is a token on the
 * `import_statement` / `export_statement`, per-specifier it is a token on the
 * `import_specifier` / `export_specifier`.
 */
describe('interpretTsImport — type-only erasure', () => {
  /** Every ParsedImport for `src`, keyed by its local name. */
  function byLocalName(src: string): Record<string, ParsedImport> {
    const out: Record<string, ParsedImport> = {};
    for (const imp of importsFor(src)) {
      out[(imp as { localName?: string }).localName ?? ''] = imp;
    }
    return out;
  }

  it('statement-level marks EVERY specifier: `import type { X, Y } from "./a"`', () => {
    const imps = byLocalName('import type { X, Y } from "./a";');
    expect(imps.X).toMatchObject({ kind: 'named', typeOnly: true });
    expect(imps.Y).toMatchObject({ kind: 'named', typeOnly: true });
  });

  it('per-specifier marks ONLY its own: `import { type X, Y } from "./a"`', () => {
    // The mixed statement. `Y` is a real runtime import of `./a`, so the pair
    // is a genuine initialization dependency — which is why the marker has to
    // be per specifier rather than per statement.
    const imps = byLocalName('import { type X, Y } from "./a";');
    expect(imps.X).toMatchObject({ typeOnly: true });
    expect(imps.Y).not.toHaveProperty('typeOnly');
  });

  it('per-specifier survives a rename: `import { type X as Y } from "./a"`', () => {
    const [imp] = importsFor('import { type X as Y } from "./a";');
    expect(imp).toEqual({
      kind: 'alias',
      localName: 'Y',
      importedName: 'X',
      alias: 'Y',
      targetRaw: './a',
      typeOnly: true,
    });
  });

  it('default form: `import type D from "./a"`', () => {
    const [imp] = importsFor('import type D from "./a";');
    expect(imp).toEqual({
      kind: 'alias',
      localName: 'D',
      importedName: 'default',
      alias: 'D',
      targetRaw: './a',
      typeOnly: true,
    });
  });

  it('namespace form: `import type * as N from "./a"`', () => {
    const [imp] = importsFor('import type * as N from "./a";');
    expect(imp).toEqual({
      kind: 'namespace',
      localName: 'N',
      importedName: './a',
      targetRaw: './a',
      typeOnly: true,
    });
  });

  it('re-export, statement-level: `export type { X, Y } from "./a"`', () => {
    const imps = byLocalName('export type { X, Y } from "./a";');
    expect(imps.X).toMatchObject({ kind: 'reexport', typeOnly: true });
    expect(imps.Y).toMatchObject({ kind: 'reexport', typeOnly: true });
  });

  it('re-export, per-specifier: `export { type X, Y } from "./a"`', () => {
    const imps = byLocalName('export { type X, Y } from "./a";');
    expect(imps.X).toMatchObject({ typeOnly: true });
    expect(imps.Y).not.toHaveProperty('typeOnly');
  });

  it('re-export rename: `export { type X as Y } from "./a"`', () => {
    const [imp] = importsFor('export { type X as Y } from "./a";');
    expect(imp).toEqual({
      kind: 'reexport',
      exportsOnly: true,
      localName: 'Y',
      importedName: 'X',
      alias: 'Y',
      targetRaw: './a',
      typeOnly: true,
    });
  });

  it('a value import carries NO `typeOnly` key at all', () => {
    // Absent, not `false`: the property is spread in only when set, so every
    // value import keeps the exact shape it had before this marker existed.
    const forms = [
      'import { X } from "./a";',
      'import X from "./a";',
      'import * as N from "./a";',
      'export { X } from "./a";',
      'export * as ns from "./a";',
      'import "./a";',
      'const p = import("./a");',
    ];
    const flagged = forms.flatMap((src) =>
      importsFor(src)
        .filter((imp) => 'typeOnly' in imp)
        .map(() => src),
    );
    expect(flagged).toEqual([]);
  });

  it('an adjacent local `type` alias does not leak onto a value re-export', () => {
    // `hasTypeKeyword` reads DIRECT children only. `export type Foo = Bar`
    // holds its `type` token inside a child `type_alias_declaration`, and it
    // is not an import at all — a subtree scan would still have to not
    // mistake it for erasure on the statement beside it.
    const imps = importsFor('export type Foo = Bar;\nexport { X } from "./a";');
    expect(imps).toHaveLength(1);
    expect(imps[0]).toEqual({
      kind: 'reexport',
      exportsOnly: true,
      localName: 'X',
      importedName: 'X',
      targetRaw: './a',
    });
  });
});

describe('resolveTsImportTarget — standard suffix + alias resolution', () => {
  function ctx(
    fromFile: string,
    paths: string[],
    extra?: Partial<TsResolveContext>,
  ): WorkspaceIndex {
    return {
      fromFile,
      allFilePaths: new Set(paths),
      ...(extra ?? {}),
    } as unknown as WorkspaceIndex;
  }

  it('resolves a relative ./ path with extension appended', () => {
    const parsed: ParsedImport = {
      kind: 'named',
      localName: 'X',
      importedName: 'X',
      targetRaw: './a',
    };
    const result = resolveTsImportTarget(parsed, ctx('src/main.ts', ['src/main.ts', 'src/a.ts']));
    expect(result).toBe('src/a.ts');
  });

  it('resolves ../ paths across directories', () => {
    const parsed: ParsedImport = {
      kind: 'named',
      localName: 'X',
      importedName: 'X',
      targetRaw: '../lib/helpers',
    };
    const result = resolveTsImportTarget(
      parsed,
      ctx('src/app/main.ts', ['src/app/main.ts', 'src/lib/helpers.ts']),
    );
    expect(result).toBe('src/lib/helpers.ts');
  });

  it('prefers an index file when the import targets a directory', () => {
    const parsed: ParsedImport = {
      kind: 'named',
      localName: 'X',
      importedName: 'X',
      targetRaw: './utils',
    };
    const result = resolveTsImportTarget(
      parsed,
      ctx('src/main.ts', ['src/main.ts', 'src/utils/index.ts']),
    );
    expect(result).toBe('src/utils/index.ts');
  });

  it('honors tsconfig path aliases — `@/services/user` → `src/services/user.ts`', () => {
    const parsed: ParsedImport = {
      kind: 'named',
      localName: 'UserService',
      importedName: 'UserService',
      targetRaw: '@/services/user',
    };
    const result = resolveTsImportTarget(
      parsed,
      ctx('src/main.ts', ['src/main.ts', 'src/services/user.ts'], {
        tsconfigs: {
          scopes: [{ dir: '', baseUrl: '', paths: [{ pattern: '@/*', targets: ['src/*'] }] }],
        },
      }),
    );
    expect(result).toBe('src/services/user.ts');
  });

  it('returns null when the target does not exist', () => {
    const parsed: ParsedImport = {
      kind: 'named',
      localName: 'X',
      importedName: 'X',
      targetRaw: './missing',
    };
    const result = resolveTsImportTarget(parsed, ctx('src/main.ts', ['src/main.ts']));
    expect(result).toBe(null);
  });

  it('returns null for dynamic-unresolved with null targetRaw', () => {
    const parsed: ParsedImport = { kind: 'dynamic-unresolved', localName: '', targetRaw: null };
    const result = resolveTsImportTarget(parsed, ctx('src/main.ts', ['src/main.ts']));
    expect(result).toBe(null);
  });

  it('resolves dynamic-resolved (literal dynamic import) the same as a static import', () => {
    const parsed: ParsedImport = {
      kind: 'dynamic-resolved',
      targetRaw: './a',
    };
    const result = resolveTsImportTarget(parsed, ctx('src/main.ts', ['src/main.ts', 'src/a.ts']));
    expect(result).toBe('src/a.ts');
  });

  it('returns null when WorkspaceIndex shape is wrong (missing allFilePaths)', () => {
    const parsed: ParsedImport = {
      kind: 'named',
      localName: 'X',
      importedName: 'X',
      targetRaw: './a',
    };
    const result = resolveTsImportTarget(parsed, {
      fromFile: 'src/main.ts',
    } as unknown as WorkspaceIndex);
    expect(result).toBe(null);
  });

  it('resolves JavaScript extensions from a JavaScript source file', () => {
    const parsed: ParsedImport = {
      kind: 'named',
      localName: 'X',
      importedName: 'X',
      targetRaw: './a',
    };
    const result = resolveTsImportTarget(parsed, ctx('src/main.js', ['src/main.js', 'src/a.js']));
    expect(result).toBe('src/a.js');
  });

  it('does not resolve a bare specifier that no config declares (#2953)', () => {
    // `components/Button` is not relative, names no package, and this workspace
    // declares no `baseUrl` to make it project-relative. The old resolver
    // answered `src/components/Button.ts` anyway, by searching the file list for
    // any path ending in the specifier — the defect in #2953. Nothing declares
    // that edge, so there is none.
    const parsed: ParsedImport = {
      kind: 'named',
      localName: 'Button',
      importedName: 'Button',
      targetRaw: 'components/Button',
    };
    const result = resolveTsImportTarget(
      parsed,
      ctx('src/main.ts', ['src/main.ts', 'src/components/Button.ts']),
    );
    expect(result).toBeNull();
  });

  it('resolves that same specifier once a tsconfig `baseUrl` declares it (#2953)', () => {
    // The other half of the arm above, and the reason it is not a regression:
    // the specifier resolves when the project says it should, and to the same
    // file. What changed is that the answer now has a declared basis.
    const parsed: ParsedImport = {
      kind: 'named',
      localName: 'Button',
      importedName: 'Button',
      targetRaw: 'components/Button',
    };
    const result = resolveTsImportTarget(
      parsed,
      ctx('src/main.ts', ['src/main.ts', 'src/components/Button.ts'], {
        tsconfigs: { scopes: [{ dir: '', baseUrl: 'src', paths: [] }] },
      }),
    );
    expect(result).toBe('src/components/Button.ts');
  });
});

describe('typescriptScopeResolver.resolveImportTarget — real wiring', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('builds no suffix index, and answers null for an undeclared bare specifier (#2953)', () => {
    // Both halves matter. The index is not built because nothing asks the
    // question it answered — "does any file's path end in this specifier?" —
    // and the specifier does not resolve because nothing in this workspace
    // declares it. The spy is what keeps the first half honest: an index built
    // and then ignored would still be per-pass work over the whole file list.
    const spy = vi.spyOn(importResolverUtils, 'buildSuffixIndex');
    const files = new Set(['src/main.ts', 'src/components/Button.ts']);

    const result = typescriptScopeResolver.resolveImportTarget!(
      'components/Button',
      'src/main.ts',
      files,
    );

    expect(result).toBeNull();
    expect(spy).not.toHaveBeenCalled();
  });

  it('returns null for unresolvable package-style imports', () => {
    const files = new Set(['src/main.ts', 'src/utils/helper.ts']);

    const result = typescriptScopeResolver.resolveImportTarget!(
      'nonexistent/Module',
      'src/main.ts',
      files,
    );

    expect(result).toBeNull();
  });

  it('resolves relative imports through the scope-resolver entry point', () => {
    const files = new Set(['src/main.ts', 'src/utils.ts']);

    const result = typescriptScopeResolver.resolveImportTarget!('./utils', 'src/main.ts', files);

    expect(result).toBe('src/utils.ts');
  });
});
