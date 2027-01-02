import assert from 'node:assert/strict';
import { assertTypeScriptRejections } from './invalid-syntax.js';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parse } from '@babel/parser';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../../../../dist/core/ingestion/languages/typescript.js';
import { collectTsExportEvidence } from '../../../../../dist/core/ingestion/languages/typescript/namespace-exports.js';
import { splitImportStatement } from '../../../../../dist/core/ingestion/languages/typescript/import-decomposer.js';
import { interpretTsImport } from '../../../../../dist/core/ingestion/languages/typescript/interpret.js';
import {
  buildJsRepoFacts,
  extractJsModuleFacts,
  resolveJsMemberPath,
} from '../../../../../dist/core/ingestion/languages/typescript/js-const-resolver.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { compilerReport } from '../../compiler-report.mjs';

const ownership = new URL(
  '../../../../../test/fixtures/compiler-conformance/typescript-module-ownership/',
  import.meta.url,
);

test('preserves each type and value star in the module ownership corpus', async () => {
  const parser = await createParserForLanguage(typescriptProvider.id, 'barrel.ts');
  for (const file of ['mixed.ts', 'mixed-owners.ts', 'type-namespace.ts', 'type-star.ts']) {
    const text = readFileSync(new URL(file, ownership), 'utf8');
    const reference = parse(text, { sourceType: 'module', plugins: ['typescript'] }).program.body;
    const raw = parser.parse(text);
    const tree = typescriptProvider.recoverParseTree?.(raw, text) ?? raw;
    assert.equal(tree.rootNode.hasError, false, file);
    assert.equal(tree.rootNode.namedChildCount, reference.length);
    for (const [i, expected] of reference.entries()) {
      assert.ok(
        expected.type === 'ExportAllDeclaration' || expected.type === 'ExportNamedDeclaration',
      );
      const statement = tree.rootNode.namedChild(i);
      assert.ok(statement);
      assert.equal(statement.type, 'export_statement');
      assert.equal(statement.startIndex, expected.start);
      assert.equal(statement.endIndex, expected.end);
      const [entry] = splitImportStatement(statement);
      assert.ok(entry);
      const actual = interpretTsImport(entry);
      assert.ok(actual?.kind === 'wildcard' || actual?.kind === 'namespace');
      assert.equal(actual.targetRaw, expected.source?.value);
      assert.equal(actual.typeOnly === true, expected.exportKind === 'type');
      assert.equal(
        actual.kind,
        expected.type === 'ExportAllDeclaration' ? 'wildcard' : 'namespace',
      );
    }
  }
});

test('recognizes type stars only at the export keyword in TS and TSX', async () => {
  for (const extension of ['ts', 'tsx']) {
    const parser = await createParserForLanguage(typescriptProvider.id, 'barrel.' + extension);
    for (const [start, alias] of [
      ['export /* first */ type /* second */ * as api', 'api'],
      ["export type * as 'space here'", 'space here'],
      ['export\ntype\n*', undefined],
      ['export\ntype\u2028*', undefined],
      ['export type *', undefined],
    ] as const) {
      const text = start + " from 'lib' with { 'resolution-mode': 'require' };";
      const raw = parser.parse(text);
      const tree = typescriptProvider.recoverParseTree?.(raw, text) ?? raw;
      assert.equal(tree.rootNode.hasError, false, text);
      const statement = tree.rootNode.firstNamedChild;
      assert.ok(statement);
      assert.equal(statement.text, text);
      const [entry] = splitImportStatement(statement);
      assert.ok(entry);
      const actual = interpretTsImport(entry);
      assert.ok(actual?.kind === 'namespace' || actual?.kind === 'wildcard');
      assert.equal(actual.kind === 'namespace' ? actual.localName : undefined, alias);
      assert.equal(actual.targetRaw, 'lib');
      assert.equal(actual.typeOnly, true);
      assert.equal(actual.loader, 'require');
    }
    for (const text of [
      "export type type * from 'x';",
      "export * type from 'x';",
      "export type * from 'x' with { 'resolution-mode': 'wrong' };",
      "export type * from 'x' with { 'resolution-mode': 'import', extra:'y' };",
      "export type * from 'x'; const invalid = ;",
      'const type = 2; export const product = type * 3;',
      "export /* type */ * from 'x';",
    ]) {
      const raw = parser.parse(text);
      assert.ok((typescriptProvider.recoverParseTree?.(raw, text) ?? raw) === raw, text);
    }
  }
  const js = await createParserForLanguage(javascriptProvider.id, 'barrel.js');
  for (const text of ["export type * from 'x';", "export\ntype * from 'x';"]) {
    const raw = js.parse(text);
    assert.equal(raw.rootNode.hasError, true);
    assert.ok((javascriptProvider.recoverParseTree?.(raw, text) ?? raw) === raw, text);
  }
});

test('recovers external module declarations without accepting exports in local scopes', async () => {
  const parser = await createParserForLanguage(typescriptProvider.id, 'modules.d.ts');
  const text = `declare module 'outer' {
  export type * from 'inner' with { 'resolution-mode': 'require' };
  export type * as names from 'inner' with { 'resolution-mode': 'import' };
}`;
  const raw = parser.parse(text);
  const tree = typescriptProvider.recoverParseTree?.(raw, text) ?? raw;
  assert.equal(tree.rootNode.hasError, false);
  const exports = tree.rootNode.descendantsOfType('export_statement');
  assert.equal(exports.length, 2);
  for (const [i, statement] of exports.entries()) {
    assert.equal(statement.parent?.parent?.childForFieldName('name')?.text, "'outer'");
    const [entry] = splitImportStatement(statement);
    assert.ok(entry);
    const actual = interpretTsImport(entry);
    assert.ok(actual?.kind === 'namespace' || actual?.kind === 'wildcard');
    assert.equal(actual.targetRaw, 'inner');
    assert.equal(actual.typeOnly, true);
    assert.equal(actual.loader, i === 0 ? 'require' : 'import');
  }
  for (const source of [
    "function f() { export type * from 'inner'; }",
    "declare namespace N { export type * from 'inner'; }",
    "module 'bare' { export type * from 'inner'; }",
    "function f() { export type * from 'inner' with { 'resolution-mode': 'import' }; }",
  ]) {
    const invalid = parser.parse(source);
    assert.ok(
      (typescriptProvider.recoverParseTree?.(invalid, source) ?? invalid) === invalid,
      source,
    );
    for (const statement of invalid.rootNode.descendantsOfType('export_statement'))
      assert.deepEqual(splitImportStatement(statement), []);
  }
});

test('distinguishes contextual type and as from erased specifiers', async () => {
  for (const file of ['entry.ts', 'entry.tsx']) {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    for (const [head, imported, local, erased] of [
      ['export { type }', 'type', 'type', false],
      ['export { type as as }', 'type', 'as', false],
      ["export { type /* gap */ as 'new name' }", 'type', 'new name', false],
      ['export type { type as X }', 'type', 'X', true],
      ['export { type type as X }', 'type', 'X', true],
      ['import { type as }', 'as', 'as', true],
      ['import { type as as Local }', 'as', 'Local', true],
      ['import { type as Local }', 'type', 'Local', false],
    ] as const) {
      const text = head + " from './module';";
      const raw = parser.parse(text);
      const tree = typescriptProvider.recoverParseTree?.(raw, text) ?? raw;
      assert.equal(tree.rootNode.hasError, false, text);
      const statement = tree.rootNode.firstNamedChild;
      assert.ok(statement);
      const spec = statement.descendantsOfType(['export_specifier', 'import_specifier'])[0];
      const reference = parse(text, { sourceType: 'module', plugins: ['typescript'] }).program
        .body[0];
      assert.ok(
        reference.type === 'ExportNamedDeclaration' || reference.type === 'ImportDeclaration',
      );
      assert.equal(spec?.startIndex, reference.specifiers[0].start);
      assert.equal(spec?.endIndex, reference.specifiers[0].end);
      assert.equal(spec?.childForFieldName('name')?.text, imported);
      assert.equal(statement.text, text);
      const [entry] = splitImportStatement(statement);
      assert.ok(entry);
      const actual = interpretTsImport(entry);
      assert.ok(actual && 'importedName' in actual);
      assert.equal(actual.importedName, imported);
      assert.equal(actual.localName, local);
      assert.equal(actual.typeOnly === true, erased);
    }
    for (const text of [
      'export { type };',
      "export { type, type } from './m';",
      "export { type as bad, live as bad } from './m';",
      "export { type T as } from './m';",
      "export { type ,,, live } from './m';",
      "import { type as 'bad' } from './m';",
      "import type { type as } from './m';",
    ]) {
      const raw = parser.parse(text);
      assert.ok((typescriptProvider.recoverParseTree?.(raw, text) ?? raw) === raw, text);
    }
  }
});

test('distinguishes ambient declarations from imported bindings forwarded by a declaration file', async () => {
  const file = 'entry.d.ts';
  const parser = await createParserForLanguage(typescriptProvider.id, file);
  for (const prefix of [
    '// import and export',
    "/* import { q } from './q'; export { q }; */",
    "type Label = 'import export';",
    "type Item = import('./q').Widget; // export",
    "declare module 'outer' { import { q } from 'lib'; export { q }; }",
    "import { q } from './q'; export declare function b(): string;",
    "export type Item = import('./q').Widget;",
  ]) {
    const text = prefix + '\ndeclare function a(): void;';
    const root = parser.parse(text).rootNode;
    assert.equal(root.hasError, false, text);
    assert.equal(collectTsExportEvidence(root, file, text), undefined, text);
  }
  const text = "import { q } from './q'; export { q as forwarded };";
  const root = parser.parse(text).rootNode;
  assert.equal(root.hasError, false);
  const evidence = collectTsExportEvidence(root, file, text);
  assert.equal(
    evidence?.localSpecifiers?.get('q')?.[0].publicName.startIndex,
    text.indexOf('forwarded'),
  );
});

test('resolves only visible members of declaration files on replay', async () => {
  const files: Record<string, string> = {};
  const calls: string[] = [];
  const declared: string[] = [];
  for (const [ext, source] of [
    ['ts', 'js'],
    ['cts', 'cjs'],
    ['mts', 'mjs'],
  ]) {
    const app = 'caller.' + ext;
    files['api.d.' + ext] =
      "import { q } from './lib." +
      source +
      "'; export declare function other(): void; declare class Item {save():number}";
    files['limited.d.' + ext] =
      "import { q } from './lib." +
      source +
      "'; export { q as forwarded }; declare class Item {save():number}";
    files['lib.d.' + ext] = 'export declare class q {read():number}';
    files[app] = [
      "import { Item } from './api." + source + "';",
      "import { Item as Hidden, forwarded } from './limited." + source + "';",
      'export function visible(x:Item) { return x.save() }',
      'export function blocked(x:Hidden) { return x.save() }',
      'export function alias(x:forwarded) { return x.read() }',
    ].join('\n');
    calls.push(
      'Function:' + app + ':visible -> Method:api.d.' + ext + ':Item.save#0',
      'Function:' + app + ':alias -> Method:lib.d.' + ext + ':q.read#0',
    );
    declared.push(
      app + '#3:41-3:49 -> api.d.' + ext + '#1:' + files['api.d.' + ext].indexOf('save'),
      app + '#5:44-5:52 -> lib.d.' + ext + '#1:24',
    );
  }
  await assertCachedCalls(files, calls, ({ repoPath, graph, usedWorkerPool }) => {
    const published = [...graph.iterRelationshipsByType('CALLS')].map((e) => e.id).sort();
    assert.deepEqual(
      published,
      calls
        .map(
          (call) =>
            'rel:CALLS:' +
            call.replace(' -> ', '->') +
            (call.includes(':visible ') ? ':3:41:3:49' : ':5:44:5:52'),
        )
        .sort(),
    );
    if (!usedWorkerPool) return;
    const { CALLS } = compilerReport(repoPath, [
      'caller.cts:2:9 TS2459',
      'caller.mts:2:9 TS2459',
      'caller.ts:2:9 TS2459',
    ]);
    assert.deepEqual(
      CALLS.sites.map((s) => s.file + '#' + s.start + '-' + s.end + ' -> ' + s.target).sort(),
      declared.sort(),
    );
  });
});

test('indexes contextual names separately in string-named ambient modules', async () => {
  const parser = await createParserForLanguage(typescriptProvider.id, 'entry.d.ts');
  const text = [
    "declare module 'outer' { export { type as as } from 'lib'; }",
    "declare module 'other' { export { type as as } from 'second'; }",
    "declare module 'third' { import { type as } from 'types'; }",
  ].join('\n');
  const raw = parser.parse(text);
  const tree = typescriptProvider.recoverParseTree?.(raw, text) ?? raw;
  assert.equal(tree.rootNode.hasError, false);
  assert.equal(tree.rootNode.text, text);
  const statements = tree.rootNode.descendantsOfType(['import_statement', 'export_statement']);
  assert.deepEqual(
    statements.map((statement) => {
      const [entry] = splitImportStatement(statement);
      assert.ok(entry);
      const fact = interpretTsImport(entry);
      assert.ok(fact && 'importedName' in fact);
      return [fact.targetRaw, fact.importedName, fact.localName, fact.typeOnly === true];
    }),
    [
      ['lib', 'type', 'as', false],
      ['second', 'type', 'as', false],
      ['types', 'as', 'as', true],
    ],
  );
});

test('accepts a unique hoisted var and rejects duplicate direct exports', async () => {
  const parser = await createParserForLanguage(typescriptProvider.id, 'entry.ts');
  for (const text of [
    'if (ready) { var type = 1; } export { type };',
    'if (ready) { var { x: type } = item; function other() { var type; } } export { type };',
    'for (var type of items) {} export { type };',
    'declare global { var type: number; } if (true) { var type = 1; } export { type };',
    "export default function bad() {} export { type as bad } from './m';",
    "export type bad = number; export { type as bad } from './m';",
  ]) {
    const raw = parser.parse(text);
    const tree = typescriptProvider.recoverParseTree?.(raw, text) ?? raw;
    assert.equal(tree.rootNode.hasError, false, text);
    assert.equal(tree.rootNode.text, text);
    const [spec] = tree.rootNode.descendantsOfType('export_specifier');
    assert.equal(spec?.childForFieldName('name')?.text, 'type', text);
  }
  for (const text of [
    'if (ready) { let type = 1; } export { type };',
    'if (ready) { function other() { var type; } } export { type };',
    'if (ready) { class Other { static { var type; } } } export { type };',
    "declare module 'one' { const type: number; } declare module 'two' { export { type }; }",
    "declare namespace N { export { type as as } from 'lib'; }",
    "export const bad = 1; export { type as bad } from './m';",
    "export function bad() {} export { type as bad } from './m';",
    "export declare function bad(): void; export { type as bad } from './m';",
    "export namespace bad { export const x = 1; } export { type as bad } from './m';",
    "export namespace bad.inner { export const x = 1; } export { type as bad } from './m';",
    "export const { x: [bad] } = { x: [1] }; export { type as bad } from './m';",
    "export default function ok() {} export { type as default } from './m';",
  ]) {
    const raw = parser.parse(text);
    assert.ok((typescriptProvider.recoverParseTree?.(raw, text) ?? raw) === raw, text);
  }
});

test('recovers a contextual export with one value or overload set', async () => {
  for (const file of ['entry.ts', 'entry.tsx']) {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    for (const text of [
      'interface type {} const type = 1; export { type };',
      'const type = 1; type type = number; export { type as run };',
      'interface type { a: string } interface type { b: number } class type {} export { type };',
      'type type = string; function type(x: string): void; function type(x: unknown) {} export { type };',
      "function type(x: string): void; function type(x: unknown) {} export { type }; export type * from './m';",
      'function t\\u0079pe(): void; /* gap */ function type(x: number): void; function type(x?: number) {} export { type as run };',
      'export function type(): Iterable<number>; export function* type() { yield 1; } export { type as run };',
      'declare function type(): void; declare function type(x: number): void; export { type };',
      "declare module 'lib' { function type(): void; function type(x: number): void; export { type }; }",
    ]) {
      const raw = parser.parse(text);
      const tree = typescriptProvider.recoverParseTree?.(raw, text) ?? raw;
      assert.equal(tree.rootNode.hasError, false, text);
      assert.equal(tree.rootNode.text, text);
      const [spec] = tree.rootNode.descendantsOfType('export_specifier');
      assert.equal(spec?.childForFieldName('name')?.text, 'type', text);
      assert.equal(spec?.startIndex, text.indexOf('export { type') + 'export { '.length, text);
    }
    assertTypeScriptRejections(parser, file, [
      ['interface type {} const type = 1; function type() {} export { type };', 2300, false],
      ['type type = number; const type = 1; type type = string; export { type };', 2451, false],
      ['class type {} type type = number; export { type };', 2300, false],
      ['type type = string; enum type { Red } export { type };', 2567, false],
      ['interface type {} const type = 1; export { type, type };', 2300, false],
      ['function type() {} function type() {} export { type };', 2393, false],
      ['function type(): void; function type(x: number): void; export { type };', 2391, false],
      ['function type(): void; const gap = 1; function type() {} export { type };', 2391, false],
      [
        'function type(): void; function other(): void; function type() {} export { type };',
        2391,
        false,
      ],
      ['declare function type(): void; function type() {} export { type };', 2384, false],
      ['export function type(): void; function type() {} export { type as run };', 2383, false],
      ['function type(): void; function type() {} const type = 1; export { type };', 2300, false],
      ['export function type(): void; export function type() {} export { type };', 2323, false],
      [
        'export function type(): void; export default function type() {} export { type };',
        2484,
        false,
      ],
    ]);
  }
});

test('forwards values named type alongside an erased class named as on replay', async () => {
  await assertCachedCalls(
    {
      'model.ts': 'export function type() {} export class as { save() {} }',
      'barrel.ts': "export { type, type as run, type as } from './model.js';",
      'entry.ts': `import { type as direct, run, type as as Widget } from './barrel.js';
export function directCall() { direct(); }
export function throughAlias() { run(); }
export function typed(item: Widget) { item.save(); }
export function erased() { new Widget(); }`,
      'decoy.ts': 'export function type() {} export class as { save() {} }',
    },
    [
      'Function:entry.ts:directCall -> Function:model.ts:type',
      'Function:entry.ts:throughAlias -> Function:model.ts:type',
      'Function:entry.ts:typed -> Method:model.ts:as.save#0',
    ],
  );
});

test('runtime constants flow through value stars but never through erased stars', async () => {
  const parser = await createParserForLanguage(typescriptProvider.id, 'barrel.ts');
  const sources = {
    'catalog.ts':
      "export const Routes = { save: '/save' }; export const type = { save: '/other' }; export default { save: '/hidden-default' };",
    'types.ts': "export type * from './catalog'; export type * as erased from './catalog';",
    'values.ts': "export * from './catalog';",
    'mixed.ts':
      "export type { Routes as Hidden } from './catalog'; export { type Routes as Gone, Routes, type as live } from './catalog';",
    'entry.ts': `import type { Routes as Direct } from './catalog';
import { type Routes as Local, Routes as Runtime } from './catalog';
import { Routes, Hidden, Gone, live } from './mixed';
import { Routes as ViaStar } from './types';
import HiddenDefault, { Routes as Live } from './values';`,
  };
  for (const recover of [false, true]) {
    const facts = buildJsRepoFacts(
      new Map(
        Object.entries(sources).map(([file, text]) => {
          const raw = parser.parse(text);
          const tree = recover ? (typescriptProvider.recoverParseTree?.(raw, text) ?? raw) : raw;
          return [file, extractJsModuleFacts(tree)] as const;
        }),
      ),
    );
    const erased = facts.byFile.get('types.ts');
    assert.ok(erased);
    assert.deepEqual([...erased.exports.keys()], []);
    assert.deepEqual(erased.starExports, []);
    assert.equal(resolveJsMemberPath('entry.ts', 'ViaStar.save', facts), null);
    assert.equal(resolveJsMemberPath('entry.ts', 'Live.save', facts), '/save');
    assert.equal(resolveJsMemberPath('entry.ts', 'HiddenDefault.save', facts), null);
    for (const name of ['Direct', 'Local', 'Hidden', 'Gone'])
      assert.equal(resolveJsMemberPath('entry.ts', name + '.save', facts), null, name);
    for (const name of ['Runtime', 'Routes'])
      assert.equal(resolveJsMemberPath('entry.ts', name + '.save', facts), '/save', name);
    assert.equal(resolveJsMemberPath('entry.ts', 'live.save', facts), '/other');
  }
});

test('typed wildcard receivers resolve without publishing erased runtime calls on replay', async () => {
  await assertCachedCalls(
    {
      'model.ts': 'export class Item { save(){} } export function work() {}',
      'types.ts':
        "export\ntype * from './model.js'; export\ntype * as names from './model.js'; export function present() {}",
      'entry.ts': `import { Item, names, work, present } from './types.js';
export function live() { present(); }
export function typed(item: Item) { item.save(); }
export function nested(item: names.Item) { item.save(); }
export function bad() { work(); names.work(); new Item(); new names.Item(); }`,
      'decoy.ts': 'export class Item { save(){} } export function work() {}',
    },
    [
      'Function:entry.ts:live -> Function:types.ts:present',
      'Function:entry.ts:typed -> Method:model.ts:Item.save#0',
      'Function:entry.ts:nested -> Method:model.ts:Item.save#0',
    ],
    ({ graph }) => {
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
          edge.sourceId,
          edge.targetId,
          edge.reason,
        ]).sort(),
        [
          ['File:entry.ts', 'File:types.ts', 'typescript-scope: import'],
          ['File:types.ts', 'File:model.ts', 'typescript-scope: import (type-only)'],
        ],
      );
    },
  );
});
