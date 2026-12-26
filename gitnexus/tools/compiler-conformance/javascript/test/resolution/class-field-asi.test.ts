import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from '@babel/parser';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import {
  javascriptProvider,
  typescriptProvider,
} from '../../../../../dist/core/ingestion/languages/typescript.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

const source = `class Product {}
class Container {
  static get
  *items() { yield new Product(); }
  async
  *values() {}
  x
  *more() {}
}
export function read() {
  const instance = new Container();
  instance.items();
  instance.values();
  instance.more();
}`;

for (const [ext, provider] of [
  ['js', javascriptProvider],
  ['ts', typescriptProvider],
] as const) {
  const file = 'app.' + ext;
  test('a field before a generator keeps its own receiver in ' + ext, async () => {
    const body = parse(source, { sourceType: 'module' }).program.body[1];
    assert.ok(body);
    assert.equal(body.type, 'ClassDeclaration');
    assert.deepEqual(
      body.body.body.map((member) => [member.type, member.start]),
      [
        ['ClassProperty', source.indexOf('static get')],
        ['ClassMethod', source.indexOf('*items')],
        ['ClassProperty', source.indexOf('async')],
        ['ClassMethod', source.indexOf('*values')],
        ['ClassProperty', source.indexOf('x\n')],
        ['ClassMethod', source.indexOf('*more')],
      ],
    );
    const read = 'Function:' + file + ':read -> ';
    const method = 'Method:' + file + ':Container.';
    await assertCachedCalls(
      { [file]: source },
      [
        read + 'Class:' + file + ':Container',
        read + method + 'items#0',
        read + method + 'values#0',
        read + method + 'more#0',
        method + 'items#0 -> Class:' + file + ':Product',
      ],
      ({ graph }) => {
        for (const [name, line, isStatic] of [
          ['get', 2, true],
          ['async', 4, false],
          ['x', 6, false],
        ] as const) {
          const field = graph.getNode('Property:' + file + ':Container.' + name)?.properties;
          assert.equal(field?.startLine, line, name);
          assert.equal(field?.isStatic, isStatic, name);
        }
        const items = graph.getNode(method + 'items#0')?.properties;
        assert.equal(items?.isStatic, false);
        assert.equal(items?.startLine, 3);
      },
    );
  });

  test('line breaks keep static and accessor modifiers attached in ' + ext, async () => {
    const parser = await createParserForLanguage(provider.id, file);
    for (const [element, modifiers] of [
      ['static\nopen() {}', ['static']],
      ['static\nget\nname() { return 1; }', ['static', 'get']],
      ['static set\nname(v) {}', ['static', 'set']],
      ['get /* 🍐\n */ value() { return 2; }', ['get']],
      ['set // retain this comment\r\nvalue(v) {}', ['set']],
      ['get\n["item"]() { return 1; }', ['get']],
      ['static\n*items() {}', ['static', '*']],
    ] as const) {
      const input = 'class C { ' + element + ' }';
      const reference = parse(input).program.body[0];
      assert.ok(reference);
      assert.equal(reference.type, 'ClassDeclaration');
      assert.equal(reference.body.body.length, 1);
      const raw = parser.parse(input);
      const tree = provider.recoverParseTree?.(raw, input) ?? raw;
      assert.equal(tree.rootNode.hasError, false, element);
      const methods = tree.rootNode.descendantsOfType('method_definition');
      assert.equal(methods.length, 1);
      const method = methods[0];
      assert.ok(method);
      assert.equal(method.text, element);
      assert.equal(method.startIndex, reference.body.body[0]?.start);
      const name = method.childForFieldName('name');
      assert.ok(name);
      const children = method.children.filter(
        (n) => n.endIndex <= name.startIndex && n.type !== 'comment',
      );
      assert.deepEqual(
        children.map((c) => c.type),
        modifiers,
        element,
      );
      const comment = method.children.find((n) => n.type === 'comment');
      assert.equal(comment?.text, element.match(/\/\*[^]*?\*\/|\/\/[^\r\n]*/)?.[0]);
      const lines = input.slice(0, name.startIndex).split('\n');
      assert.deepEqual(name.startPosition, { row: lines.length - 1, column: lines.at(-1)?.length });
    }
  });

  test('consecutive class fields retain every original token range in ' + ext, async () => {
    const parser = await createParserForLanguage(provider.id, file);
    const parts = Array.from({ length: 64 }, (_, i) => 'field' + i + '\n*run' + i + '() {}');
    const input = 'class C {\n' + parts.join('\n') + '\n}';
    const raw = parser.parse(input);
    const repaired = provider.recoverParseTree?.(raw, input) ?? raw;
    assert.equal(repaired.rootNode.hasError, false);
    const reference = parse(input).program.body[0];
    assert.ok(reference);
    assert.equal(reference.type, 'ClassDeclaration');
    const body = repaired.rootNode.descendantsOfType('class_body')[0];
    assert.ok(body);
    assert.deepEqual(
      body.namedChildren.map((member) => [member.startIndex, member.endIndex, member.text]),
      reference.body.body.map(({ start, end }) => {
        assert.ok(start != null && end != null);
        return [start, end, input.slice(start, end)];
      }),
    );
  });

  test(
    'class field insertion preserves source locations and rejects unrelated errors in ' + ext,
    async () => {
      const parser = await createParserForLanguage(provider.id, file);
      const recover = (text: string) => {
        const raw = parser.parse(text);
        return provider.recoverParseTree?.(raw, text) ?? raw;
      };
      const text = 'class C { /* 🥭 */ asyn\\u{63}\r\n["field"] = 1;\nget\n*items(){} }';
      const root = recover(text).rootNode;
      assert.equal(root.hasError, false);
      assert.equal(root.text, text);
      const method = root.descendantsOfType('method_definition')[0];
      assert.ok(method);
      assert.equal(method.startIndex, text.indexOf('*items'));
      assert.deepEqual(method.startPosition, { row: 3, column: 0 });
      assert.equal(method.text, '*items(){}');
      for (const element of ['static *items(){}', 'get\n["item"](){}', 'async *items(){}']) {
        const body = recover('class C { ' + element + ' }').rootNode.descendantsOfType(
          'class_body',
        )[0];
        assert.ok(body);
        assert.deepEqual(
          body.namedChildren.map((node) => node.type),
          ['method_definition'],
        );
      }
      for (const element of ['x *items(){}', 'get\n*items( {', 'x = 1\n*items(){}']) {
        const invalid = 'class C { ' + element + ' }';
        assert.throws(() => parse(invalid), SyntaxError);
        assert.equal(recover(invalid).rootNode.hasError, true);
      }
    },
  );
}
