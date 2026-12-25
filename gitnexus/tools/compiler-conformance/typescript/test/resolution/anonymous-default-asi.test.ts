import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '@babel/parser';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../../../../dist/core/ingestion/languages/typescript.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const [ext, provider] of [
  ['js', javascriptProvider],
  ['ts', typescriptProvider],
] as const) {
  test(`keeps .${ext} statements after anonymous default declarations outside the body`, async () => {
    const prefix = 'function marker() { return 1; }\nexport default ';
    const caller = `Function:entry.${ext}:run -> `;
    await assertCachedCalls(
      {
        [`factory.${ext}`]: prefix + 'function () { marker(); } if (true) { marker(); }',
        [`sequence.${ext}`]: prefix + 'function* () { yield marker(); } if (true) { marker(); }',
        [`stream.${ext}`]: prefix + 'async function* () { yield marker(); } + marker();',
        [`types.${ext}`]: 'export default class { read() {} } if (true) { let result = 1; }',
        [`decoy.${ext}`]:
          'export function make() {} export function items() {} export class Box { read() {} }',
        [`entry.${ext}`]: `import make from './factory';
import items from './sequence';
import stream from './stream';
import Box from './types';
export function run() {
  make(); items(); stream();
  const box = new Box();
  box.read();
}`,
      },
      [
        ...['factory', 'sequence', 'stream'].flatMap((name) => [
          caller + `Function:${name}.${ext}:default`,
          `Function:${name}.${ext}:default -> Function:${name}.${ext}:marker`,
          `File:${name}.${ext} -> Function:${name}.${ext}:marker`,
        ]),
        caller + `Class:types.${ext}:default@0:15`,
        caller + `Method:types.${ext}:default@0:15.read#0`,
      ],
    );
  });

  // Test262 module-code/eval-export-dflt-{cls,fun,gen}-anon-semi.js
  test(`checks .${ext} statement boundaries against the module grammar`, async () => {
    const parser = await createParserForLanguage(provider.id, 'entry.' + ext);
    for (const value of ['class {}', 'function () {}', 'function* () {}', 'async function () {}']) {
      for (const next of ['if (true) {}', '(other)();', '+ other();']) {
        const source = `export default /* 🌿 */ ${value} ${next}`;
        const [declaration, statement] = parse(source, { sourceType: 'module' }).program.body;
        const raw = parser.parse(source);
        const tree = provider.recoverParseTree?.(raw, source) ?? raw;
        assert.equal(tree.rootNode.hasError, false, source);
        assert.equal(tree.rootNode.text, source);
        assert.equal(tree.rootNode.firstNamedChild?.endIndex, declaration?.end, source);
        assert.equal(tree.rootNode.lastNamedChild?.startIndex, statement?.start, source);
        assert.equal(provider.recoverParseTree?.(tree, source), tree);
      }
    }
    for (const expr of ['() => {}', '(function () {})', '(class {})']) {
      const source = `export default ${expr} if (true) {}`;
      assert.throws(() => parse(source, { sourceType: 'module' }), SyntaxError);
      const raw = parser.parse(source);
      assert.equal(provider.recoverParseTree?.(raw, source), raw, source);
    }
    const expression = 'export default (function () {})();';
    const grouped = parser.parse(expression);
    assert.equal(provider.recoverParseTree?.(grouped, expression), grouped);
  });
}
