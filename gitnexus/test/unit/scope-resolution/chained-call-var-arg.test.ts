/**
 * #4739: calling a call result whose inner call has a positional variable
 * argument (`f(v)(2)`, `f(v)(v)`, `f(v + 1)(2)`) must keep the inner CALLS
 * edge to `f`. The shared synthesizer used to mint an indirect invoke of `v`
 * on the outer call, which shares a start position with the inner site and
 * deferred that site off ordinary free-call resolution.
 */
import { describe, expect, it } from 'vitest';
import { emitJsScopeCaptures } from '../../../src/core/ingestion/languages/javascript/captures.js';
import { emitPythonScopeCaptures } from '../../../src/core/ingestion/languages/python/index.js';
import { emitTsScopeCaptures } from '../../../src/core/ingestion/languages/typescript/captures.js';
import { callsFrom, createCallableFixtures } from '../../helpers/callable-value-flow.js';
import { runPipelineFromRepo } from '../../integration/resolvers/helpers.js';

const { runSource } = createCallableFixtures(runPipelineFromRepo);

const PYTHON_SOURCE = `
def f(x):
    def inner(y):
        return y
    return inner

def call_const(v):
    f(v)(2)

def call_same(v):
    f(v)(v)

def call_expr(v):
    f(v + 1)(2)
`;

const JS_SOURCE = `
function f(x) {
  return function inner(y) { return y; };
}
function call_const(v) { f(v)(2); }
function call_same(v) { f(v)(v); }
function call_expr(v) { f(v + 1)(2); }
`;

const TS_SOURCE = `
function f(x: number) {
  return function inner(y: number) { return y; };
}
function call_const(v: number) { f(v)(2); }
function call_same(v: number) { f(v)(v); }
function call_expr(v: number) { f(v + 1)(2); }
`;

function invokeCallees(
  matches: ReadonlyArray<Record<string, { text: string } | undefined>>,
): string[] {
  return matches
    .filter((match) => match['@callable-flow.invoke'] !== undefined)
    .map((match) => match['@callable-flow.callee']?.text ?? '');
}

describe('chained call of a call result with a variable argument (#4739)', () => {
  it.each([
    ['Python', () => invokeCallees(emitPythonScopeCaptures(PYTHON_SOURCE, 'main.py'))],
    ['JavaScript', () => invokeCallees(emitJsScopeCaptures(JS_SOURCE, 'main.js'))],
    ['TypeScript', () => invokeCallees(emitTsScopeCaptures(TS_SOURCE, 'main.ts'))],
  ] as const)('does not mint an indirect invoke of v for %s captures', (_lang, callees) => {
    expect(callees()).not.toContain('v');
  });

  it.each([
    {
      language: 'C++',
      extension: 'cpp',
      source: `#include <functional>
#include <utility>
int target(int x) { return x; }
template<class F> int forwarded(F&& f) { return std::forward<F>(f)(2); }
int cast() { auto g = target; return static_cast<int (*)(int)>(g)(2); }
int moved() { auto g = target; return std::move(g)(2); }
int caller() { return forwarded(target); }
`,
      callers: ['forwarded', 'cast', 'moved'],
    },
    {
      language: 'C#',
      extension: 'cs',
      source: `using System;
class P {
  static int target(int x) => x;
  static int wrapped(Func<int, int> f) => new Func<int, int>(f)(6);
  static int caller() => wrapped(target);
}
`,
      callers: ['wrapped'],
    },
    {
      language: 'Python',
      extension: 'py',
      source: `import functools
def target(x): return x
def bound(fn): return functools.partial(fn, 1)()
def caller(): return bound(target)
`,
      callers: ['bound'],
    },
  ])(
    'follows a $language wrapper that hands its callable back',
    async ({ extension, source, callers }) => {
      const result = await runSource(extension, source);
      for (const caller of callers) {
        expect(callsFrom(result, caller)).toContainEqual(
          expect.objectContaining({ target: 'target' }),
        );
      }
    },
    60_000,
  );

  it('keeps an indirect invoke through a Python callback parameter', () => {
    expect(
      invokeCallees(
        emitPythonScopeCaptures('def target():\n    pass\ndef caller(fn):\n    fn(2)\n', 'main.py'),
      ),
    ).toEqual(['fn']);
  });

  it.each([
    { language: 'Python', extension: 'py', source: PYTHON_SOURCE },
    { language: 'JavaScript', extension: 'js', source: JS_SOURCE },
    { language: 'TypeScript', extension: 'ts', source: TS_SOURCE },
  ])(
    'keeps CALLS to f for $language f(v)(2) / f(v)(v) / f(v + 1)(2)',
    async ({ extension, source }) => {
      const result = await runSource(extension, source);
      expect(callsFrom(result, 'call_const')).toContainEqual(
        expect.objectContaining({ target: 'f' }),
      );
      expect(callsFrom(result, 'call_same')).toContainEqual(
        expect.objectContaining({ target: 'f' }),
      );
      expect(callsFrom(result, 'call_expr')).toContainEqual(
        expect.objectContaining({ target: 'f' }),
      );
    },
    60_000,
  );
});
