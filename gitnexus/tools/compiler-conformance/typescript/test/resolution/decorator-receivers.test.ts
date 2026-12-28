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
    const chain = 'chain.' + ext;
    const host = 'receiver.' + ext;
    const files = {
      [chain]: `class Kit { tag(parts: TemplateStringsArray) { return (v: unknown, c: DecoratorContext) => {}; } }
const kit = new Kit();
function make(): Kit { return kit; }
{ @(kit.tag\`\`) class A {} }
{ class B { @(make().tag\`test\`) run() {} } }
{ class C { @(kit.tag\`\`) run() {} } }
export {};`,
      [tag]: `function deco(parts: TemplateStringsArray, ...values: number[]) { return (value: unknown, ctx: DecoratorContext) => {}; }
function code() { return 42; }
const mark = (_v: unknown, _ctx: DecoratorContext) => {};
@mark! class Marker {}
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
const provider = new Provider();
@decorate!() class Direct {}
@provider!.decorate() class Receiver {}
@provider.decorate!() class Selected {}
class Holder {
  @provider /* 🧪 */ !.decorate!() run() {}
}
export const good = factory().decorate();`,
    };
    await assertCachedCalls(
      files,
      [
        `File:${chain} -> Class:${chain}:Kit`,
        `Class:${chain}:A -> Method:${chain}:Kit.tag#1`,
        `Method:${chain}:B.run#0 -> Function:${chain}:make`,
        `Method:${chain}:B.run#0 -> Method:${chain}:Kit.tag#1`,
        `Method:${chain}:C.run#0 -> Method:${chain}:Kit.tag#1`,
        `Class:${tag}:C -> Function:${tag}:deco`,
        `Class:${tag}:C -> Function:${tag}:code`,
        `Method:${tag}:C.run#0 -> Function:${tag}:deco`,
        `File:${tag} -> Function:${tag}:deco`,
        `Function:${host}:factory -> Class:${host}:Provider`,
        `File:${host} -> Class:${host}:Provider`,
        `Class:${host}:Direct -> Function:${host}:decorate`,
        `Class:${host}:Receiver -> Method:${host}:Provider.decorate#0`,
        `Class:${host}:Selected -> Method:${host}:Provider.decorate#0`,
        `Method:${host}:Holder.run#0 -> Method:${host}:Provider.decorate#0`,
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

  it('attributes calls to inline decorator functions in ' + ext, async () => {
    const file = 'decorators.' + ext;
    await assertCachedCalls(
      {
        [file]: `function note() {}
function decorate() {}
@(((_value: Function, _context: ClassDecoratorContext) => { note() }))
export class Ticket {
  @(function decorate(_value: Function, _context: ClassMethodDecoratorContext) { note() })
  read() {}
  @(function decorate(_value: Function, _context: ClassMethodDecoratorContext) { note() })
  write() {}
}
export function outer() { return decorate() }`,
      },
      [
        `Function:${file}:fn@2:3 -> Function:${file}:note`,
        `Function:${file}:Ticket.decorate@4:4 -> Function:${file}:note`,
        `Function:${file}:Ticket.decorate@6:4 -> Function:${file}:note`,
        `Function:${file}:outer -> Function:${file}:decorate`,
      ],
      ({ repoPath, usedWorkerPool }) => {
        if (!usedWorkerPool) return;
        assert.deepEqual(
          compilerReport(repoPath).publishedCalls.map(({ caller, target }) => [caller, target]),
          [
            [`${file}#3:3`, `${file}#1:0`],
            [`${file}#5:4`, `${file}#1:0`],
            [`${file}#7:4`, `${file}#1:0`],
            [`${file}#10:7`, `${file}#2:0`],
          ],
        );
      },
    );
  });

  it('preserves malformed parenthesized decorators in ' + ext, async () => {
    const file = 'invalid.' + ext;
    const provider = getProviderForFile(file);
    assert.ok(provider);
    const parser = await createParserForLanguage(provider.id, file);
    for (const expression of [
      '()',
      '(...args)',
      '(a,)',
      '(,a)',
      '(a,,b)',
      '(a',
      'x\n!()',
      'x /*\n*/ !()',
      'x!=y',
    ]) {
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
