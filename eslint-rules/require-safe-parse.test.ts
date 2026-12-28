import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import tsParser from '@typescript-eslint/parser';
import { ESLint, RuleTester } from 'eslint';
import rule from './require-safe-parse.ts';

RuleTester.describe = describe;
RuleTester.it = it;

const tester = new RuleTester({ languageOptions: { parser: tsParser } });
const error = { messageId: 'useSafeParse' };

tester.run('require-safe-parse', rule, {
  valid: [
    'parseSourceSafe(parser, source);',
    'JSON.parse(text);',
    'globalThis.JSON.parse(text);',
    'Date.parse(text);',
    'parser.parse();',
    "parser.parse('grammar smoke test');",
    'parser.parse(`constant`);',
    "parser['parse'](source);",
    { code: 'parser.parse(source);', filename: 'tree-sitter/safe-parse.ts' },
    { code: 'parser.parse(source);', filename: 'parser.test.ts' },
    { code: 'parser.parse(source);', filename: 'parser.spec.tsx' },
  ],
  invalid: [
    {
      code: 'const tree: Tree = parser.parse(source);',
      output: 'const tree: Tree = parseSourceSafe(parser, source);',
      errors: [error],
    },
    {
      code: 'this.parser.parse(source, oldTree, { includedRanges });',
      output: 'parseSourceSafe(this.parser, source, oldTree, { includedRanges });',
      errors: [error],
    },
    {
      code: 'getParser(lang).parse(`prefix ${source}`);',
      output: 'parseSourceSafe(getParser(lang), `prefix ${source}`);',
      errors: [error],
    },
  ],
});

it('applies both local rules in ingestion and neither in the web app', async () => {
  const eslint = new ESLint({ cwd: fileURLToPath(new URL('..', import.meta.url)) });
  const code = 'parser.parse(source); const _edge = { confidence: 0.5 };';
  const [core] = await eslint.lintText(code, {
    filePath: 'gitnexus/src/core/ingestion/call-processor.ts',
  });
  assert.deepEqual(
    core.messages.map(({ ruleId }) => ruleId),
    ['gitnexus/require-safe-parse', 'gitnexus/no-inline-confidence'],
  );

  const [web] = await eslint.lintText(code, { filePath: 'gitnexus-web/src/App.tsx' });
  assert.deepEqual(web.messages, []);
});
