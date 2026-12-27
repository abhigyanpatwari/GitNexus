import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { useFixture } from '../../../support/fixtures.js';
import { SupportedLanguages } from 'gitnexus-shared';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import {
  buildJsRepoFacts,
  extractJsModuleFacts,
  isAxiosNamespace,
  resolveJsMemberPath,
} from '../../../../../dist/core/ingestion/languages/typescript/js-const-resolver.js';
import { emitJsScopeCaptures } from '../../../../../dist/core/ingestion/languages/javascript/captures.js';
import { emitTsScopeCaptures } from '../../../../../dist/core/ingestion/languages/typescript/captures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

// ECMA-262 HostLoadImportedModule and TC39 Import Text. An attributed
// request can refer to JS source as data, including the importing file.
test('retains runtime dependencies for mixed data re-exports in either order', async () => {
  const source = `export { type Foo, default as text } from './first.js' with {type: 'text'};
export { default as other, type Bar } from './last.js' with {type: 'text'};
export { type Foo as Only, type Bar as Also } from './types.js' with {type: 'text'};`;
  const matches = emitTsScopeCaptures(source, 'barrel.ts');
  const loaded = matches.filter((m) => m['@import.kind']?.text === 'side-effect');
  assert.deepEqual(
    loaded.map((m) => m['@import.source'].text),
    ['./first.js', './last.js'],
  );
  const contents =
    'export type Foo = string; export type Bar = number; export default function invoke() {}';
  await assertCachedCalls(
    {
      'barrel.ts': source,
      'first.ts': contents,
      'last.ts': contents,
      'types.ts': contents,
      'app.ts':
        "import {text, other} from './barrel.js'; export function invalid() { text(); other() }",
    },
    [],
    ({ graph }) => {
      const imports = Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
        edge.sourceId,
        edge.targetId,
      ]);
      assert.deepEqual(imports.sort(), [
        ['File:app.ts', 'File:barrel.ts'],
        ['File:barrel.ts', 'File:first.ts'],
        ['File:barrel.ts', 'File:last.ts'],
      ]);
    },
  );
});

for (const ext of ['js', 'ts']) {
  const language = ext === 'js' ? SupportedLanguages.JavaScript : SupportedLanguages.TypeScript;
  test('keeps explicit data namespace exports at their written aliases in ' + ext, () => {
    const source = `export * as ns from './data.json' with {type: 'json'};
import * as raw from './data.json' with {type: 'json'};
export { raw as forwarded };
export * as code from './service.js';
export * from './data.json' with {type: 'json'};
const lazy = import('./data.json', {with: {type: 'json'}});`;
    const emit = ext === 'js' ? emitJsScopeCaptures : emitTsScopeCaptures;
    const matches = emit(source, 'barrel.' + ext);
    const namespaces = matches.filter((m) => m['@declaration.namespace']);
    assert.deepEqual(
      namespaces.map((m) => {
        const name = m['@declaration.name'];
        const span = name.range;
        return [
          name.text,
          m['@declaration.namespace'].text,
          span.startLine,
          span.startCol,
          span.endLine,
          span.endCol,
        ];
      }),
      [
        ['ns', '* as ns', 1, 12, 1, 14],
        ['forwarded', 'forwarded', 3, 16, 3, 25],
        ['code', '* as code', 4, 12, 4, 16],
      ],
    );
    for (const match of namespaces) {
      assert.equal(match['@declaration.is-exported'].text, 'true');
      assert.equal(match['@declaration.binding-name'].text, '');
      assert.equal(match['@import.data'], undefined);
    }
    const exports = matches.filter((m) => m['@import.kind']?.text === 'reexport-namespace');
    assert.deepEqual(
      exports.map((m) => [m['@import.alias'].text, !!m['@import.data']]),
      [
        ['ns', true],
        ['forwarded', true],
        ['code', false],
      ],
    );
  });

  describe('namespace imports from an attributed barrel in ' + ext, () => {
    const barrel = 'barrel.' + ext;
    const reader = 'reader.' + ext;
    const targets: string[] = [];
    const result = useFixture(
      'data-namespace',
      {
        'data.json': '{"label":"document"}',
        'service.js': 'export function run() {}',
        'star.js': 'export function ns() {} export function forwarded() {}',
        [barrel]: `export * as ns from './data.json' with {type:'json'};
import * as raw from './data.json' with {type:'json'};
export { raw as forwarded };
export * as content from './service.js' with {type:'text'};
export * as code from './service.js';
export * from './star.js';`,
        [reader]: `import { ns, forwarded, content, code } from './barrel.js';
export const direct = ns, viaAlias = forwarded, text = content, ordinary = code;
export function use() { code.run(); }
export function blocked() { ns(); forwarded(); content.run(); }`,
      },
      {
        workerPoolSize: 1,
        skipDerivedGraphPhases: true,
        onScopeResolved({ parsedFiles, referenceBindings }) {
          const file = parsedFiles.find((item) => item.filePath === reader);
          if (!file) return;
          for (const site of file.referenceSites) {
            if (site.kind !== 'read') continue;
            const binding = referenceBindings.get(site);
            const target =
              binding?.status === 'resolved' ? binding.targetDefIds.join() : binding?.status;
            targets.push(site.name + ' -> ' + target);
          }
        },
      },
    );

    test('binds namespace reads without exposing callable data exports in ' + ext, () => {
      assert.deepEqual(targets, [
        'ns -> def:' + barrel + '#1:7:Namespace:ns',
        'forwarded -> def:' + barrel + '#3:16:Namespace:forwarded',
        'content -> def:' + barrel + '#4:7:Namespace:content',
        'code -> def:' + barrel + '#5:7:Namespace:code',
      ]);
      const calls = result().graph.iterRelationshipsByType('CALLS');
      assert.deepEqual(
        Array.from(calls, (edge) => [edge.sourceId, edge.targetId]),
        [['Function:' + reader + ':use', 'Function:service.js:run']],
      );
    });
  });

  test('data imports keep dependencies without callable JS exports in ' + ext, async () => {
    await assertCachedCalls(
      {
        'service.js': `export default function invoke() {}
export function run() {}`,
        'decoy.js': `export function run() {}`,
        'star.js': `export function forwarded() {}
export function local() {}
export function ordinaryStar() {}`,
        ['main.' + ext]: String.raw`import ordinary from './service.js';
import doc from './service.js' with { type: 'text' };
import blob from './service.js' with {type: 'json'};
import sheet from './service.js' with {type: 'css'};
import custom from './service.js' with {type: 'custom'};
import * as data from './service.js' with { 'typ\u0065': 'te\x78t' };
import require from './service.js' with {type:'text'};
import self from './main.js' with {type:'text'};
export default function origin() {}
export function plain() { return ordinary(); }
import empty from './service.js' with {};
export function plainAttributes() { return empty(); }
export async function ordinaryOptions() {
  const mod = await import('./service.js', {with:{}});
  return mod.run();
}
export async function lazy() { const ns = await import('./service.js'); return ns.run(); }
export function blocked() { doc(); blob(); data.default(); data.run(); self(); }
export function attributed() { sheet(); custom(); }
export function shadow() { const other = require('./decoy.js'); other.run(); }`,
        ['barrel.' + ext]: `export {default as forwarded} from './service.js' with {type:'text'};
export * as contents from './service.js' with {type:'json'};
export {default as style} from './service.js' with {type:'css'};
export * from './service.js' with {type:'text'};
import raw from './service.js' with {type:'text'};
export {raw as local};
export * from './star.js';`,
        ['reader.' + ext]:
          `import {forwarded, contents, run, local, ordinaryStar, style} from './barrel.js';
export function allowed() { ordinaryStar(); }
export function blocked() { forwarded(); contents.run(); run(); local(); style(); }`,
        ['delayed.' + ext]: `export async function blocked() {
  const data = await import(/* asset */ './service.js', {with:{type:'text'}});
  data.run();
  data.default();
}`,
        ['options.' + ext]: `export async function blocked(options) {
  const {run: dynamic} = await import('./service.js', {with:{type:'json'}});
  const ns = await import('./service.js', {['with']:{['type']:'text'}});
  const sheet = await import('./service.js', {with:{type:'css'}});
  const other = await import('./service.js', {with:{type:'custom'}});
  sheet.default(); other.run();
  const unknown = await import('./service.js', options);
  dynamic(); ns.run(); unknown.run();
}`,
      },
      [
        'Function:main.' + ext + ':plain -> Function:service.js:invoke',
        'Function:main.' + ext + ':plainAttributes -> Function:service.js:invoke',
        'Function:main.' + ext + ':ordinaryOptions -> Function:service.js:run',
        'Function:main.' + ext + ':lazy -> Function:service.js:run',
        'Function:reader.' + ext + ':allowed -> Function:star.js:ordinaryStar',
      ],
      ({ graph }) => {
        const dependencies = Array.from(graph.iterRelationshipsByType('IMPORTS'), (edge) => [
          edge.sourceId,
          edge.targetId,
          edge.reason?.endsWith('(deferred)'),
        ]);
        assert.deepEqual(dependencies.sort(), [
          ['File:barrel.' + ext, 'File:service.js', false],
          ['File:barrel.' + ext, 'File:star.js', false],
          ['File:delayed.' + ext, 'File:service.js', true],
          ['File:main.' + ext, 'File:service.js', false],
          ['File:options.' + ext, 'File:service.js', true],
          ['File:reader.' + ext, 'File:barrel.' + ext, false],
        ]);
      },
    );
  });

  test('resolves star ambiguity before selecting a namespace member in ' + ext, async () => {
    const app = 'app.' + ext;
    const parser = await createParserForLanguage(language, app);
    const facts = (source: string) => extractJsModuleFacts(parser.parse(source));
    const repo = buildJsRepoFacts(
      new Map([
        ['base.js', facts("export const X = '/path';")],
        ['mirror.js', facts("export { X } from './base.js';")],
        ['left.js', facts("export * as ns from './base.js';")],
        ['right.js', facts("export * as ns from './mirror.js';")],
        ['via.js', facts("export { ns } from './left.js';")],
        ['local.js', facts("import * as ns from './base.js'; export { ns };")],
        ['mixed.js', facts("export * from './left.js'; export * from './local.js';")],
        ['shared.js', facts("export * from './left.js'; export * from './via.js';")],
        ['ambiguous.js', facts("export * from './left.js'; export * from './right.js';")],
        ['deep.js', facts("export * from './ambiguous.js'; export * from './via.js';")],
        ['explicit.js', facts("export * from './ambiguous.js'; export { ns } from './left.js';")],
        [
          app,
          facts(`import { ns as distinct } from './ambiguous.js';
import { ns as shared } from './shared.js';
import { ns as local } from './local.js';
import { ns as mixed } from './mixed.js';
import * as deep from './deep.js';
import { ns as explicit } from './explicit.js';`),
        ],
      ]),
    );
    assert.equal(resolveJsMemberPath(app, 'shared.X', repo), '/path');
    assert.equal(resolveJsMemberPath(app, 'explicit.X', repo), '/path');
    assert.equal(resolveJsMemberPath(app, 'distinct.X', repo), null);
    assert.equal(resolveJsMemberPath(app, 'deep.ns.X', repo), null);
    assert.equal(resolveJsMemberPath(app, 'local.X', repo), '/path');
    assert.equal(resolveJsMemberPath(app, 'mixed.X', repo), null);
  });

  test('a default expression has its own export binding in ' + ext, async () => {
    const app = 'app.' + ext;
    const parser = await createParserForLanguage(language, app);
    const facts = (source: string) => extractJsModuleFacts(parser.parse(source));
    for (const [declaration, suffix] of [
      ["import * as route from './base.js';", '.path'],
      ["import { path as route } from './base.js';", ''],
      ["const route = { path: '/path' };", '.path'],
      ["const route = '/path';", ''],
    ]) {
      for (const live of [true, false]) {
        const publish = live ? 'export { route as default };' : 'export default route;';
        const repo = buildJsRepoFacts(
          new Map([
            ['base.js', facts("export const path = '/path';")],
            ['holder.js', facts(declaration + ' export { route }; ' + publish)],
            ['named.js', facts("export { route } from './holder.js';")],
            ['alias.js', facts("export { default as route } from './holder.js';")],
            ['barrel.js', facts("export * from './named.js'; export * from './alias.js';")],
            [app, facts("import direct from './holder.js'; import { route } from './barrel.js';")],
          ]),
        );
        assert.equal(resolveJsMemberPath(app, 'direct' + suffix, repo), '/path', declaration);
        assert.equal(
          resolveJsMemberPath(app, 'route' + suffix, repo),
          live ? '/path' : null,
          declaration,
        );
      }
    }
  });

  test('data modules cannot supply JS route constants or an axios client in ' + ext, async () => {
    const app = 'app.' + ext;
    const barrel = 'barrel.' + ext;
    const parser = await createParserForLanguage(language, app);
    const facts = (source: string) => extractJsModuleFacts(parser.parse(source));
    const repo = buildJsRepoFacts(
      new Map([
        ['service.js', facts("export default '/direct'; export const route = '/forwarded';")],
        ['star.js', facts("export const named = '/decoy'; export const ordinaryStar = '/star';")],
        [
          barrel,
          facts(`export {default as named} from './service.js' with { type:'json' };
export * from './service.js' with { type:'text' };
export * from './star.js';`),
        ],
        [
          app,
          facts(`import ordinary from './service.js';
import data from './service.js' with {type:'text'};
import sheet from './service.js' with {type:'css'};
import {named, route, ordinaryStar} from './barrel.${ext}';
import axios from 'axios' with {type:'json'};`),
        ],
      ]),
    );
    assert.equal(resolveJsMemberPath(app, 'ordinary', repo), '/direct');
    assert.equal(resolveJsMemberPath(app, 'ordinaryStar', repo), '/star');
    for (const name of ['data', 'sheet', 'named', 'route'])
      assert.equal(resolveJsMemberPath(app, name, repo), null, name);
    assert.equal(isAxiosNamespace(app, 'axios', repo), false);
  });

  test('only unshadowed require supplies HTTP facts in ' + ext, async () => {
    const parser = await createParserForLanguage(language, 'app.' + ext);
    const facts = (source: string) => extractJsModuleFacts(parser.parse(source));
    // Node returns an ESM namespace by default. The string export
    // 'module.exports' explicitly replaces the result of require().
    const calls = `const route = require('./override.js');
const service = require('./service.js');
const axios = require('axios');
const http = require('axios');`;
    const repo = buildJsRepoFacts(
      new Map([
        ['service.js', facts("export default '/direct';")],
        [
          'override.js',
          facts(
            "const path='/direct'; export { path as 'module.exports' }; export default '/decoy';",
          ),
        ],
        ['plain.' + ext, facts(calls + 'function nested(require) {}')],
        ['data.' + ext, facts(calls + "import require from './service.js' with {type:'text'};")],
        ['local.' + ext, facts(calls + 'function require(path) { return path; }')],
        ['pattern.' + ext, facts('const {load: require} = loader;' + calls)],
      ]),
    );
    assert.equal(resolveJsMemberPath('plain.' + ext, 'route', repo), '/direct');
    assert.equal(resolveJsMemberPath('plain.' + ext, 'service', repo), null);
    assert.equal(resolveJsMemberPath('plain.' + ext, 'service.default', repo), '/direct');
    for (const file of ['data.', 'local.', 'pattern.']) {
      assert.equal(resolveJsMemberPath(file + ext, 'route', repo), null, file);
      assert.equal(resolveJsMemberPath(file + ext, 'service.default', repo), null, file);
    }
    for (const name of ['axios', 'http']) {
      assert.equal(isAxiosNamespace('plain.' + ext, name, repo), true, name);
      for (const file of ['data.', 'local.', 'pattern.'])
        assert.equal(isAxiosNamespace(file + ext, name, repo), false, file + name);
    }
  });
}
