import assert from 'node:assert/strict';
import { describe, it, useFixture } from '../../../support/fixtures.js';
import { getProviderForFile } from '../../../../../dist/core/ingestion/languages/index.js';
import { extractParsedFile } from '../../../../../dist/core/ingestion/scope-extractor-bridge.js';

export function checkCallSyntax(file: string) {
  describe('Tagged calls in ' + file, () => {
    const source = [
      'tag``;',
      'tag`a\\n\\${literal}b`;',
      '((tag))`a${/* comment */ callback}${42}b${"ok"}`;',
      'c.format`${nested`${inner()}`}`;',
      'tag(`ordinary`, callback);',
    ].join('\n');
    const provider = getProviderForFile(file);
    assert.ok(provider);
    const parsed = extractParsedFile(provider, source, file);
    assert.ok(parsed);
    provider.collectCaptureSideChannel?.(file);

    it('counts the template object and direct substitutions, including nested calls', () => {
      const calls = parsed.referenceSites.filter((site) => site.kind === 'call');
      assert.deepEqual(
        calls.map(({ name, arity, argumentTypes }) => [name, arity, argumentTypes]),
        [
          ['tag', 1, ['TemplateStringsArray']],
          ['tag', 1, ['TemplateStringsArray']],
          ['tag', 4, ['TemplateStringsArray', '', 'number', 'string']],
          ['format', 2, ['TemplateStringsArray', '']],
          ['nested', 2, ['TemplateStringsArray', '']],
          ['inner', 0, []],
          ['tag', 2, ['string', '']],
        ],
      );
    });

    it('binds a callback substitution to its actual parameter slot and source range', () => {
      const args = parsed.callableFlowSites?.filter((flow) => flow.kind === 'argument');
      assert.deepEqual(
        args?.map(({ callSite, parameterIndex, source }) => [
          callSite.startLine,
          parameterIndex,
          source.name,
          source.atRange.startCol,
        ]),
        [
          [3, 1, 'callback', source.split('\n')[2].indexOf('callback')],
          [5, 1, 'callback', source.split('\n')[4].indexOf('callback')],
        ],
      );
    });
  });

  describe('Method identity in ' + file, () => {
    const result = useFixture(
      'method-identity',
      {
        [file]: String.raw`export {};
function privateBody() {}
function publicBody() {}
function symbolBody() {}
function namedBody() {}
function staticBody() {}
function normalBody() {}
class Parent {
  ['#action']() {}
  ['[Symbol.iterator]']() {}
  run() {}
}
class Child extends Parent {
  #action() {}
  [Symbol.iterator]() {}
  static run() {}
  inheritedPublic() { this['#action'](); }
  inheritedNamed() { this['[Symbol.iterator]'](); }
  inheritedNormal() { this.run(); }
}
class Both {
  #\u0061ction() { privateBody(); }
  ['#action']() { publicBody(); }
  [Symbol.iterator]() { symbolBody(); }
  ['[Symbol.iterator]']() { namedBody(); }
  static run() { staticBody(); }
  run() { normalBody(); }
  \u0063ode() {}
  ['café']() {}
  callPrivate() { this.#action(); }
  callPublic() { this['#action'](); }
  callSymbol() { this[Symbol.iterator](); }
  callNamed() { this['[Symbol.iterator]'](); }
  callStatic() { Both.run(); }
  static forward() { this.run(); }
  callNormal() { this.run(); }
  callCode() { this.code(); }
  callEscaped() { this.\u0063ode(); }
  callBracket() { this['code'](); }
  callUnicode() { this.caf\u{E9}(); }
  dynamic(key) { this[key](); }
  shadowed(Symbol) { this[Symbol.iterator](); }
  static nestedArrow() { return () => this.run(); }
  static nestedFunction() { return function inner() { this.run(); }; }
  static() { this.run(); }
  \u0063allback = () => {};
  callField() { this.callback(); }
  callEscapedField() { this.\u0063allback(); }
  callBracketField() { this['callback'](); }
  callEscapedSymbol() { this[Sym\u0062ol.it\u0065rator](); }
  ['["#action"]']() {}
  callQuoted() { this['["#action"]'](); }
  callEscapedPrivate() { this.#\u0061ction(); }
  shadowedEscaped(Sym\u0062ol) { this[Symbol.iterator](); }
}
class Decoy { code() {} café() {} callback() {} }
const handlers = {
  \u0061rrow: () => { privateBody(); },
  \u006Eamed: function () { publicBody(); },
  \u0063ode() { normalBody(); },
};
const decoys = { arrow: () => {}, named: function () {}, code() {} };
function fromArrow() { handlers.arrow(); }
function fromNamed() { handlers.\u006Eamed(); }
function fromShort() { handlers["code"](); }
function fromDecoy() { decoys.arrow(); }
const data = { \u0061rrow: 1 };`,
      },
      { skipDerivedGraphPhases: true, workerPoolSize: 1 },
    );
    it('publishes one callable per escaped key while retaining data properties', () => {
      const properties = result().graph.nodes.filter((node) => node.label === 'Property');
      assert.deepEqual(
        properties.map((node) => node.properties.startLine),
        [66],
      );
    });
    it('preserves both endpoints even when methods share a spelling and arity', () => {
      const { graph } = result();
      const line = (id: string) => {
        const start = graph.getNode(id)?.properties.startLine;
        assert.ok(start !== undefined, 'Missing declaration line for ' + id);
        return start + 1;
      };
      const calls = [...graph.iterRelationshipsByType('CALLS')].map((edge) => [
        line(edge.sourceId),
        line(edge.targetId),
      ]);
      assert.deepEqual(
        calls.sort((a, b) => a[0] - b[0]),
        [
          [17, 9],
          [18, 10],
          [19, 11],
          [22, 2],
          [23, 3],
          [24, 4],
          [25, 5],
          [26, 6],
          [27, 7],
          [30, 22],
          [31, 23],
          [32, 24],
          [33, 25],
          [34, 26],
          [35, 26],
          [36, 27],
          [37, 28],
          [38, 28],
          [39, 28],
          [40, 29],
          [43, 26],
          [45, 27],
          [47, 46],
          [48, 46],
          [49, 46],
          [50, 24],
          [52, 51],
          [53, 22],
          [58, 2],
          [59, 3],
          [60, 7],
          [63, 58],
          [64, 59],
          [65, 60],
          [66, 62],
        ],
      );
    });
  });
}
