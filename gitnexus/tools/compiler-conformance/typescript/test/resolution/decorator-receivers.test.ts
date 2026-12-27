import assert from 'node:assert/strict';
import { it } from 'node:test';
import { getProviderForFile } from '../../../../../dist/core/ingestion/languages/index.js';
import { extractParsedFile } from '../../../../../dist/core/ingestion/scope-extractor-bridge.js';
import { createParserForLanguage } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { compilerReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const ext of ['ts', 'tsx']) {
  it('captures calls and tagged templates inside decorator expressions in ' + ext, async () => {
    const tag = 'tag.' + ext;
    const host = 'receiver.' + ext;
    const files = {
      [tag]: `function deco(parts: TemplateStringsArray, ...values: number[]) { return (value: unknown, ctx: DecoratorContext) => {}; }
function code() { return 42; }
@(deco\`hello \${code()}\`) class C {
  @(deco\`method\`) run() {}
}
export const ok = deco\`plain\`;`,
      [host]: `function decorate() { return (v: unknown, c: DecoratorContext) => {}; }
class Provider {
  decorate() { return (v: unknown, c: DecoratorContext) => {}; }
}
function factory(): Provider { return new Provider(); }
@(factory().decorate()) class C {}
@((factory().decorate())) class D {}
@(factory()['decorate']()) class E {}
export const good = factory().decorate();`,
    };
    await assertCachedCalls(
      files,
      [
        `Class:${tag}:C -> Function:${tag}:deco`,
        `Class:${tag}:C -> Function:${tag}:code`,
        `Method:${tag}:C.run#0 -> Function:${tag}:deco`,
        `File:${tag} -> Function:${tag}:deco`,
        `Function:${host}:factory -> Class:${host}:Provider`,
        ...[`Class:${host}:C`, `Class:${host}:D`, `Class:${host}:E`, `File:${host}`].flatMap(
          (owner) => [
            `${owner} -> Function:${host}:factory`,
            `${owner} -> Method:${host}:Provider.decorate#0`,
          ],
        ),
      ],
      ({ repoPath, usedWorkerPool }) => {
        if (!usedWorkerPool) return;
        const calls = compilerReport(repoPath).CALLS.sites;
        for (const [file, source] of Object.entries(files)) {
          const provider = getProviderForFile(file);
          assert.ok(provider);
          const parsed = extractParsedFile(provider, source, file);
          assert.ok(parsed);
          provider.collectCaptureSideChannel?.(file);
          assert.deepEqual(
            parsed.referenceSites
              .filter((site) => site.kind === 'call')
              .map(({ atRange: r }) => `${r.startLine}:${r.startCol}-${r.endLine}:${r.endCol}`)
              .sort(),
            calls
              .filter((site) => site.file === file)
              .map(({ start, end }) => start + '-' + end)
              .sort(),
          );
        }
      },
    );
  });

  it('preserves malformed parenthesized decorators in ' + ext, async () => {
    const file = 'invalid.' + ext;
    const provider = getProviderForFile(file);
    assert.ok(provider);
    const parser = await createParserForLanguage(provider.id, file);
    for (const expression of ['()', '(...args)', '(a,)', '(,a)', '(a,,b)', '(a']) {
      const source = '@' + expression + ' class C {}';
      const tree = parser.parse(source);
      assert.equal(tree.rootNode.hasError, true, source);
      assert.equal(provider.recoverParseTree?.(tree, source) ?? tree, tree, source);
    }
  });
}

it('evaluates decorator receivers outside the decorated class and keeps the caller of each arrow', async () => {
  const base =
    'export class Base { make(..._args: unknown[]) { return (..._args: unknown[]) => {}; } decorate(..._args: unknown[]) {} }';
  await assertCachedCalls(
    {
      'provider.ts': base,
      'decoy.ts': base,
      'entry.ts': `import { Base } from './provider.js';
import { Base as Decoy } from './decoy.js';
export class Host extends Base {
  local() { return (..._args: unknown[]) => {}; }
  build() {
    class Inner extends Decoy {
      @(super.make(() => {
        const runner = () => super.make();
        class Other extends Decoy { run() { return super.make(); } }
        return runner;
      }))
      read() { return super.make(); }
      @(super.decorate)
      write() {}
      @(this.local())
      check() {}
    }
    return Inner;
  }
}`,
    },
    [
      'Method:entry.ts:Host.build#0 -> Method:provider.ts:Base.make',
      'Function:entry.ts:fn@6:19.runner@7:8 -> Method:provider.ts:Base.make',
      'Method:entry.ts:Host.Inner.Other.run#0 -> Method:decoy.ts:Base.make',
      'Method:entry.ts:Host.Inner.read#0 -> Method:decoy.ts:Base.make',
      'Method:entry.ts:Host.build#0 -> Method:entry.ts:Host.local#0',
    ],
    ({ graph }) => {
      assert.deepEqual(
        Array.from(graph.iterRelationshipsByType('ACCESSES'), (edge) => edge.id).sort(),
        [
          'rel:ACCESSES:Method:entry.ts:Host.build#0->Class:entry.ts:Host.Inner:read:18:11:18:16',
          'rel:ACCESSES:Method:entry.ts:Host.build#0->Method:provider.ts:Base.decorate:read:13:8:13:22',
        ],
      );
    },
  );
});
