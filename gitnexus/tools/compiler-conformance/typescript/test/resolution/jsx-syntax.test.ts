import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '@babel/parser';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../../../../dist/core/ingestion/languages/typescript.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const [file, provider] of [
  ['view.jsx', javascriptProvider],
  ['view.tsx', typescriptProvider],
] as const) {
  test('checks JSX statement boundaries against the written module in ' + file, async () => {
    const parser = await createParserForLanguage(provider.id, file);
    const jsx = '<Card/>';
    for (const declaration of ['import { Card } from "./ui.js"', 'export * from "./ui.js"']) {
      for (const gap of ['\n', '\r', '\r\n', '\u2028', '\u2029', '/* 📝\n */', ' // title\n']) {
        const source = declaration + gap + jsx;
        const [, statement] = parse(source, { sourceType: 'module', plugins: ['jsx'] }).program
          .body;
        const raw = parser.parse(source);
        const fixed = provider.recoverParseTree?.(raw, source) ?? raw;
        const root = fixed.rootNode;
        assert.equal(root.hasError, false, source);
        assert.equal(
          root.firstNamedChild?.childForFieldName('source')?.endIndex,
          declaration.length,
        );
        const [element] = root.descendantsOfType('jsx_self_closing_element');
        assert.equal(element.text, jsx);
        assert.equal(element.startIndex, statement.start);
        assert.equal(element.endIndex, statement.end);
        assert.equal(provider.recoverParseTree?.(fixed, source), fixed);
      }
    }
  });

  test(
    'keeps numeric character references in JSX text and quoted attributes in ' + file,
    async () => {
      const parser = await createParserForLanguage(provider.id, file);
      const source = `const untouched = "&#128007;"; // &#128017;
function render(){return <Card title="&#128007;">&#x0001F415;&#128017;{"&#128008;"}{note()}</Card>}`;
      parse(source, { sourceType: 'module', plugins: ['jsx'] });
      const raw = parser.parse(source);
      const fixed = provider.recoverParseTree?.(raw, source) ?? raw;
      const root = fixed.rootNode;
      assert.equal(root.hasError, false);
      assert.equal(root.text, source);
      assert.deepEqual(
        root
          .descendantsOfType('html_character_reference')
          .map((n) => [n.text, n.startIndex, n.endIndex]),
        ['&#128007;', '&#x0001F415;', '&#128017;'].map((text) => {
          const start = source.lastIndexOf(text);
          return [text, start, start + text.length];
        }),
      );
      assert.ok(root.descendantsOfType('string').some((n) => n.text === '"&#128008;"'));
      const [call] = root.descendantsOfType('call_expression');
      assert.equal(call.text, 'note()');
      assert.equal(call.startIndex, source.indexOf('note()'));
      assert.equal(provider.recoverParseTree?.(fixed, source), fixed);
    },
  );

  test('keeps invalid JSX or missing statement boundaries unresolved in ' + file, async () => {
    const parser = await createParserForLanguage(provider.id, file);
    for (const source of [
      'import { Card } from "./ui.js" <Card/>',
      'import { Card } from "./ui.js" /* same line */ <Card/>',
      'export * from "./ui.js" <Card/>',
      'const value = "text"\n<Card/>',
      'export default "text"\n<Card/>',
      'import "./ui.js"\n<Card></Other>',
      'import "./ui.js"\n<Card',
      '<Card>&#128007;</Other>',
      '<Card>&#128007;</Card>; const missing = ;',
    ]) {
      assert.throws(() => parse(source, { sourceType: 'module', plugins: ['jsx'] }));
      const raw = parser.parse(source);
      // TSX preserves mismatched tag names in the tree. Babel rejects the
      // pair and recovery must leave both original names intact.
      if (provider === typescriptProvider && source.endsWith('</Other>')) {
        const [element] = raw.rootNode.descendantsOfType('jsx_element');
        assert.equal(element.childForFieldName('open_tag')?.text, '<Card>');
        assert.equal(element.childForFieldName('close_tag')?.text, '</Other>');
      } else assert.equal(raw.rootNode.hasError, true, source);
      assert.equal(provider.recoverParseTree?.(raw, source), raw, source);
    }
    // Babel preserves an out-of-range numeric sequence as ordinary JSX text.
    const text = '<Card>&#1114112;</Card>';
    parse(text, { sourceType: 'module', plugins: ['jsx'] });
    const original = parser.parse(text);
    const checked = provider.recoverParseTree?.(original, text) ?? original;
    assert.deepEqual(checked.rootNode.descendantsOfType('html_character_reference'), []);
  });

  test('retains imported JSX and child calls through cache replay in ' + file, async () => {
    const components =
      'export function Card(props) { return null } export function note() { return 1 }';
    await assertCachedCalls(
      {
        'components.js': components,
        'decoy.js': components,
        [file]: `import { Card, note } from "./components.js"
<Card/>
export function render(){return <Card title="&#128007;">&#128017;{note()}</Card>}`,
      },
      [
        'File:' + file + ' -> Function:components.js:Card',
        'Function:' + file + ':render -> Function:components.js:Card',
        'Function:' + file + ':render -> Function:components.js:note',
      ],
    );
  });
}
