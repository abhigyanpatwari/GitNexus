import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '@babel/parser';
import { getProviderForFile } from '../../../../../dist/core/ingestion/languages/index.js';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { compilerReport } from '../../compiler-report.mjs';

for (const file of ['app.js', 'app.ts', 'app.tsx']) {
  test('ends block-bodied arrows before a new expression in ' + file, async () => {
    const provider = getProviderForFile(file);
    assert.ok(provider);
    const parser = await createParserForLanguage(provider.id, file);
    for (const source of [
      'const cb = () => { work(); }\n(work)();',
      'cb = async () => {} // end\r\n(next)();',
      'const nested = () => () => {} /* 🦊\n */ (next)();',
      'const cb = () => {}\u2028[work()];',
      'const cb = () => {}\n`hello ${work()}`;',
    ]) {
      const { body } = parse(source).program;
      const raw = parser.parse(source);
      const fixed = provider.recoverParseTree?.(raw, source) ?? raw;
      assert.equal(fixed.rootNode.hasError, false, source);
      const statements = fixed.rootNode.namedChildren.filter((node) => !node.isExtra);
      assert.deepEqual(
        statements.map((node) => [node.startIndex, node.endIndex]),
        body.map((node) => [node.start, node.end]),
        source,
      );
      assert.equal(statements[1]?.type, 'expression_statement');
      assert.equal(provider.recoverParseTree?.(fixed, source), fixed);
    }
  });

  test('preserves true calls and malformed continuations in ' + file, async () => {
    const provider = getProviderForFile(file);
    assert.ok(provider);
    const parser = await createParserForLanguage(provider.id, file);
    for (const source of [
      'const value = (() => {})\n();',
      'const value = function () {}\n();',
      'const value = () => work\n();',
    ]) {
      assert.equal(parse(source).program.body.length, 1);
      const raw = parser.parse(source);
      assert.equal(provider.recoverParseTree?.(raw, source), raw, source);
      assert.equal(raw.rootNode.descendantsOfType('call_expression').length, 1, source);
    }
    for (const source of [
      'const cb = () => {} /* no line break */ (work)();',
      'const cb = () => {}\n();',
      'outer(() => {}\n(work)());',
      'for (let cb = () => {}\n(work)(); ) {}',
    ]) {
      assert.throws(() => parse(source), SyntaxError);
      const raw = parser.parse(source);
      assert.equal(provider.recoverParseTree?.(raw, source), raw, source);
    }
  });

  test('keeps the arrow owner and the next call on replay in ' + file, async () => {
    const run = 'Function:' + file + ':run';
    const cb = run + '.cb@2:2';
    const ext = file === 'app.js' ? '.js' : '.ts';
    const work = 'Function:library' + ext + ':work';
    const library = 'export function work() { return 1; }';
    await assertCachedCalls(
      {
        ['library' + ext]: library,
        ['decoy' + ext]: library,
        [file]: `import { work } from './library.js';
export function run() {
  const cb = () => { work(); } // next call belongs to run
  (work)();
  cb();
}`,
      },
      [cb + ' -> ' + work, run + ' -> ' + work, run + ' -> ' + cb],
      ({ repoPath, usedWorkerPool }) => {
        if (usedWorkerPool && ext === '.ts') {
          assert.deepEqual(
            compilerReport(repoPath).CALLS.sites.map(({ start, target }) => [start, target]),
            [
              ['3:21', 'library.ts#1:7'],
              ['4:2', 'library.ts#1:7'],
              ['5:2', file + '#3:13'],
            ],
          );
        }
      },
    );
  });
}
