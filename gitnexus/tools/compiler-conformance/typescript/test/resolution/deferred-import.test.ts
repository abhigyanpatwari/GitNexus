import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '@babel/parser';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../../../../dist/core/ingestion/languages/typescript.js';
import { splitImportStatement } from '../../../../../dist/core/ingestion/languages/typescript/import-decomposer.js';
import { interpretTsImport } from '../../../../../dist/core/ingestion/languages/typescript/interpret.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

const deferred = "import /* keyword */ defer /* phase */ * as service from './api.js'";

test('the deferred namespace retains the import clause and original member owner', async () => {
  for (const ext of ['ts', 'tsx', 'mts']) {
    const parser = await createParserForLanguage(typescriptProvider.id, 'entry.' + ext);
    for (const source of [
      deferred + ';',
      deferred + " with { mode: 'esm' };",
      deferred + "\nwith { format: 'plain' };",
      "import\ndefer\n* as service from './api.js';",
    ]) {
      const [expected] = parse(source, {
        sourceType: 'module',
        plugins: ['typescript', 'deferredImportEvaluation'],
      }).program.body;
      assert.ok(expected.type === 'ImportDeclaration' && expected.phase === 'defer');
      const raw = parser.parse(source);
      const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(tree.rootNode.hasError, false, source);
      const statement = tree.rootNode.firstNamedChild;
      assert.equal(statement?.type, 'import_statement');
      assert.equal(statement.text, source);
      const name = statement.descendantsOfType('namespace_import')[0].lastNamedChild;
      assert.equal(name?.startIndex, expected.specifiers[0].local.start);
      assert.equal(name?.endIndex, expected.specifiers[0].local.end);
      const matches = splitImportStatement(statement);
      assert.equal(matches.length, 1);
      const binding = interpretTsImport(matches[0]);
      assert.ok(binding?.kind === 'namespace');
      assert.equal(binding.localName, 'service');
      assert.equal(binding.typeOnly === true, false);
      assert.equal(binding.targetRaw, expected.source.value);
      assert.ok((typescriptProvider.recoverParseTree?.(tree, source) ?? tree) === tree);
    }
  }
});

test('only a complete TypeScript deferred namespace may lose its phase marker during parsing', async () => {
  const js = await createParserForLanguage(javascriptProvider.id, 'entry.js');
  const raw = js.parse(deferred);
  assert.ok((javascriptProvider.recoverParseTree?.(raw, deferred) ?? raw) === raw);
  const ts = await createParserForLanguage(typescriptProvider.id, 'entry.ts');
  for (const source of [
    "import defer, * as service from 'api';",
    "import defer from 'api';",
    "import defer { run } from 'api';",
    "import type defer * as service from 'api';",
    "import defer * as this from 'api';",
    "import defer * as aw\\u0061it from 'api';",
    "function inner(){ import defer * as service from 'api'; }",
    deferred + " with { mode: 'esm', mode: 'commonjs' };",
    deferred + '; function incomplete( {',
  ]) {
    const tree = ts.parse(source);
    assert.ok((typescriptProvider.recoverParseTree?.(tree, source) ?? tree) === tree, source);
  }
});

test('deferred calls retain the original request and reject invalid arguments', async () => {
  for (const ext of ['ts', 'tsx']) {
    const parser = await createParserForLanguage(typescriptProvider.id, 'entry.' + ext);
    for (const source of [
      "import.defer('./api.js')",
      "import /* phase */ . defer /* module */ ('./api.js', {})",
      "import. /* keyword */ defer('./api.js',)",
    ]) {
      const raw = parser.parse(source);
      const tree = typescriptProvider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(tree.rootNode.hasError, false, source);
      const call = tree.rootNode.descendantsOfType('call_expression')[0];
      assert.equal(call.text, source);
      const args = call.childForFieldName('arguments');
      assert.equal(args?.startIndex, source.indexOf('('));
      assert.deepEqual(interpretTsImport(splitImportStatement(call)[0]), {
        kind: 'dynamic-resolved',
        targetRaw: './api.js',
      });
    }
    for (const source of [
      'import.defer()',
      'import.defer(...paths)',
      'import.defer(, path)',
      'import.defer(path,,options)',
      'import.defer(path, options, extra)',
      "type Bad = import.defer('./api.js').Item",
      "import defer('./api.js')",
    ]) {
      const raw = parser.parse(source);
      assert.equal(typescriptProvider.recoverParseTree?.(raw, source) ?? raw, raw, source);
    }
  }
});

test('only the namespace member is callable after a deferred import on replay', async () => {
  await assertCachedCalls(
    {
      'entry.ts': deferred + ';\nexport function run() { return service.draw(); }',
      'api.ts': 'export function draw() { return 1; }',
      'decoy.ts': 'export function draw() { return -1; }',
    },
    ['Function:entry.ts:run -> Function:api.ts:draw'],
  );
});
