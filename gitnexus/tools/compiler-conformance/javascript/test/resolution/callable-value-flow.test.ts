import {
  createCallableFixtures,
  callableCallSiteLines,
  callableTargetIds,
} from '../../../../../test/helpers/callable-value-flow.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { registerCallableCases } from '../../../support/callable-value-flow.js';
import { describe, expect, it, runPipelineFromRepo } from '../../../support/fixtures.js';
import { SupportedLanguages } from 'gitnexus-shared';
const PROVIDER_FLOW_CASES = [
  {
    language: SupportedLanguages.JavaScript,
    extension: 'js',
    caller: 'invoke',
    target: 'target',
    source: `
function target() {}
function invoke(callback) { callback(); }
const first = target;
const second = first;
invoke(second);
`,
  },
] as const;

const { runSource } = createCallableFixtures(runPipelineFromRepo);

describe('callable value flow', () => {
  registerCallableCases(PROVIDER_FLOW_CASES);

  for (const file of ['object.js', 'object.ts']) {
    it('keeps a grouped member store on the lexical receiver in ' + file, async () => {
      const type = file.endsWith('.ts') ? ': { cb: () => void }' : '';
      const fn = (name: string) => 'Function:' + file + ':' + name;
      await assertCachedCalls(
        {
          [file]: `function target() {}
function other() {}
function plain(obj${type}) {
  { const guard = 1; obj.cb = target; }
  const alias = obj.cb; alias();
}
function grouped(obj${type}) {
  { const guard = 2; (obj).cb = target; }
  const alias = obj.cb; alias();
}
function spaced(obj${type}) {
  { const guard = 3; obj /* receiver */ .cb = target; }
  const alias = obj.cb; alias();
}
function hidden(obj${type}) {
  { const obj = { cb: other }; (obj).cb = target; }
  const alias = obj.cb; alias();
}`,
        },
        ['plain', 'grouped', 'spaced'].map((name) => fn(name) + ' -> ' + fn('target')),
      );
    });
  }
  it('keeps the declaration as a target when a function is reassigned through its own name and the RHS is unresolvable (#2522 review)', async () => {
    const result = await runSource(
      'js',
      `
import { fancyGreet } from 'external-pkg';
function greet() {}
function entry() {
  greet = fancyGreet;
  greet();
}
`,
    );

    expect(callableCallSiteLines(result, 'entry', 'greet')).toEqual([6]);
  }, 60_000);

  it('unions the declaration with a resolvable reassignment target (inclusion semantics)', async () => {
    const result = await runSource(
      'js',
      `
function greet() {}
function fancy() {}
function entry() {
  greet = fancy;
  greet();
}
`,
    );

    expect(callableCallSiteLines(result, 'entry', 'greet')).toEqual([6]);
    expect(callableCallSiteLines(result, 'entry', 'fancy')).toEqual([6]);
  }, 60_000);

  it('keeps the last of 33 sequential assignments as the only reaching target', async () => {
    const targets = Array.from({ length: 33 }, (_, index) => `target${index}`);
    const result = await runSource(
      'js',
      [
        ...targets.map((name) => `function ${name}() {}`),
        `let callback = ${targets[0]};`,
        ...targets.slice(1).map((name) => `callback = ${name};`),
        'callback();',
      ].join('\n'),
    );

    expect(callableTargetIds(result, 'main.js')).toEqual(['Function:main.js:target32']);
    expect(callableCallSiteLines(result, 'main.js', 'target32')).toEqual([67]);
  }, 60_000);

  for (const file of ['app.js', 'app.ts']) {
    it('preserves a copied callback and its argument after 33 writes in ' + file, async () => {
      const targets = Array.from({ length: 33 }, (_, i) => 'fn' + i);
      await assertCachedCalls(
        {
          [file]: [
            ...targets.map((name) => `function ${name}() {}`),
            'function take(callback) { callback(); }',
            'export function caller() {',
            '  let f = fn0;',
            ...targets.slice(1).map((name) => `  f = ${name};`),
            '  const saved = f; f = fn2;',
            '  take(saved);',
            '  saved();',
            '  f();',
            '}',
          ].join('\n'),
          'other.js': 'export function fn32() {}',
        },
        [
          `Function:${file}:caller -> Function:${file}:take`,
          `Function:${file}:caller -> Function:${file}:fn2`,
          `Function:${file}:caller -> Function:${file}:fn32`,
          `Function:${file}:take -> Function:${file}:fn32`,
        ],
        (result) => {
          expect(callableCallSiteLines(result, 'take', 'fn32')).toEqual([34]);
          expect(callableCallSiteLines(result, 'caller', 'fn32')).toEqual([71]);
          expect(callableCallSiteLines(result, 'caller', 'fn2')).toEqual([72]);
        },
      );
    });
  }

  it('suppresses rather than partially emitting an over-cap candidate set', async () => {
    const targets = Array.from({ length: 33 }, (_, index) => `target${index}`);
    const result = await runSource(
      'js',
      [
        ...targets.map((name) => `function ${name}() {}`),
        'function atLimit(cb) { cb(); }',
        'function overLimit(cb) { cb(); }',
        ...targets.slice(0, 32).map((name) => `atLimit(${name});`),
        ...targets.map((name) => `overLimit(${name});`),
      ].join('\n'),
    );

    // The limit applies to the number of possible targets at the same call.
    expect(callableTargetIds(result, 'atLimit')).toEqual(
      targets
        .slice(0, 32)
        .map((name) => 'Function:main.js:' + name)
        .sort(),
    );
    expect(callableTargetIds(result, 'overLimit')).toEqual([]);
    expect(callableTargetIds(result, 'main.js')).toEqual([]);
  }, 60_000);
});
