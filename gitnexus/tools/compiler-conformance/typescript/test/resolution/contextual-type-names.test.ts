import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { typescriptProvider } from '../../../../../dist/core/ingestion/languages/typescript.js';

for (const file of ['names.ts', 'names.tsx']) {
  test('distinguishes primitive types from namespace and parameter names in ' + file, async () => {
    const parser = await createParserForLanguage(typescriptProvider.id, file);
    for (const name of [
      'any',
      'boolean',
      'never',
      'number',
      'object',
      'string',
      'symbol',
      'undefined',
      'unknown',
    ]) {
      const source = `type Input = (${name}) => string;
type Value = ${name} /* 🧪 */ .Item;
type Deep = ${name}.Nested.Item;
type Original = (${name});`;
      const raw = parser.parse(source);
      const fixed = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      const root = fixed.rootNode;
      assert.equal(root.hasError, false, source);
      const [parameter] = root.descendantsOfType('required_parameter');
      const [qualified, nested] = root.descendantsOfType('nested_type_identifier');
      const binding = parameter.childForFieldName('pattern');
      const owner = qualified.childForFieldName('module');
      assert.equal(binding?.text, name);
      assert.equal(binding?.startIndex, source.indexOf(name));
      assert.equal(owner?.text, name);
      assert.equal(owner?.startIndex, source.indexOf(name + ' /*'));
      assert.equal(qualified.childForFieldName('name')?.text, 'Item');
      assert.equal(nested.childForFieldName('module')?.text, name + '.Nested');
      assert.deepEqual(
        root.descendantsOfType('parenthesized_type').map((n) => n.text),
        ['(' + name + ')'],
      );
      assert.equal(typescriptProvider.recoverParseTree?.(fixed, source), fixed);
    }
    for (const source of [
      'type Bad = (void) => string;',
      'type Bad = (true) => unknown;',
      'type Bad = false.Item;',
      'type Bad = (string) => void.Item;',
      'type Bad = null.Item;',
      'type Bad = ((string)) => number;',
      'const invalid = (void) => true;',
      'const broken = void.Item;',
      'export {}; declare const await: any; class Child extends await {}',
      'export {}; declare const await: any; export declare class Child extends await {}',
    ]) {
      const raw = parser.parse(source);
      assert.equal(raw.rootNode.hasError, true, source);
      assert.equal(typescriptProvider.recoverParseTree?.(raw, source), raw, source);
    }
  });
}

test('preserves await as an ambient class base at the written location', async () => {
  for (const ext of ['ts', 'mts', 'cts', 'd.ts', 'd.mts', 'd.cts']) {
    const parser = await createParserForLanguage(typescriptProvider.id, 'api.' + ext);
    for (const suffix of [
      '',
      '\nexport interface Marker {}',
      '\nexport declare function marker(): Child;',
    ]) {
      const source =
        'export {}; declare const await: any; declare class Child extends await {}' + suffix;
      const raw = parser.parse(source);
      const fixed = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(fixed.rootNode.hasError, false, ext);
      const [clause] = fixed.rootNode.descendantsOfType('extends_clause');
      const base = clause.childForFieldName('value');
      assert.equal(base?.type, 'identifier');
      assert.equal(base?.text, 'await');
      assert.equal(base?.startIndex, source.lastIndexOf('await'));
      assert.equal(typescriptProvider.recoverParseTree?.(fixed, source), fixed);
    }
  }
});

test('keeps ambient bases, callback returns and qualified receivers exact on cache replay', async () => {
  await assertCachedCalls(
    {
      'ambient.d.ts': `export {};
declare class await { read(): string; }
declare class Child extends /* base */ await {}`,
      'names.ts': `namespace string { export interface Item { read(): void } }
interface Item { read(): void }
type Callback = (string) => string.Item;
function run(input: string.Item) { input.read(); }`,
      'missing.ts': `interface Local { run(): void }
declare namespace number { interface Else {} }
function missing(input: number.Local) { input.run(); }`,
    },
    ['Function:names.ts:run -> Method:names.ts:string.Item.read#0'],
    ({ graph }) => {
      const targets = (kind: 'EXTENDS' | 'USES') =>
        [...graph.iterRelationshipsByType(kind)]
          .map(({ sourceId, targetId }) => sourceId + ' -> ' + targetId)
          .sort();
      assert.deepEqual(targets('EXTENDS'), [
        'Class:ambient.d.ts:Child -> Class:ambient.d.ts:await',
      ]);
      assert.deepEqual(targets('USES'), [
        'Function:names.ts:run -> Interface:names.ts:string.Item',
        'TypeAlias:names.ts:Callback -> Interface:names.ts:string.Item',
      ]);
    },
  );
});
