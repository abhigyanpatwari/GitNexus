import { describe, expect, it } from 'vitest';
import type { CppArgumentCalls } from '../../../../src/core/ingestion/languages/cpp/argument-calls.js';
import { collectCppCaptureSideChannel } from '../../../../src/core/ingestion/languages/cpp/capture-side-channel.js';
import { cppProvider } from '../../../../src/core/ingestion/languages/c-cpp.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';

/** The recorded facts, with each range replaced by the source it covers. */
function facts(source: string, file = 'main.cpp') {
  expect(extractParsedFile(cppProvider, source, file)).toBeDefined();
  const recorded = structuredClone(collectCppCaptureSideChannel(file))?.argumentCalls;
  if (!recorded) return undefined;
  const lines = source.split('\n');
  const text = (key: string) => {
    const [line, start, endLine, end] = key.split(/[:-]/).map(Number);
    expect(endLine).toBe(line);
    return lines[line - 1].slice(start, end);
  };
  const calls: CppArgumentCalls['calls'] = {};
  for (const [key, inputs] of Object.entries(recorded.calls))
    calls[text(key)] = inputs.map((input) => input && text(input));
  const returns = Object.entries(recorded.returns).map(([key, type]) => [text(key), type]);
  const moves = Object.entries(recorded.moves).map(([key, { written }]) => [text(key), written]);
  return { calls, returns: Object.fromEntries(returns), moves: Object.fromEntries(moves) };
}

describe('C++ facts about arguments that are calls', () => {
  it('records the call that supplies each argument', () => {
    expect(facts('void run() { g(1, make(), a.b(c())); }')?.calls).toEqual({
      'g(1, make(), a.b(c()))': [null, 'make()', 'a.b(c())'],
      'a.b(c())': ['c()'],
    });
  });

  it('gives an argument the same position with and without comments', () => {
    expect(facts('void run() { g(1, make(), h()); }')?.calls).toEqual({
      'g(1, make(), h())': [null, 'make()', 'h()'],
    });
    const commented = 'g(/* a */ 1, /* b */ make() /* c */, h(/* d */) /* e */)';
    expect(facts(`void run() { ${commented}; }`)?.calls).toEqual({
      [commented]: [null, 'make()', 'h(/* d */)'],
    });
  });

  it('keeps the position of an argument that cannot be parsed', () => {
    expect(facts('void run() { g([fn name], make()); }')?.calls).toEqual({
      'g([fn name], make())': [null, 'make()'],
    });
  });

  it('records nothing for a call without such an argument', () => {
    expect(facts('void run(int x) { g(x, 1); h(); }')).toBeUndefined();
  });

  it.each([
    ['const S& f();', 'const S&'],
    ['S&& f();', 'S&&'],
    ['const S f();', 'const S'],
    ['S const* f();', 'const S*'],
    ['S* const& f();', 'S* const&'],
    ['ns::Box<int>* f() { return nullptr; }', 'ns::Box<int>*'],
  ])('keeps the complete return type of %s', (source, type) => {
    expect(facts(source)?.returns).toEqual({ f: type });
  });

  it.each([
    ['ns::S x', 'ns::S'],
    ['const ns::S& x', 'const ns::S&'],
    ['ns::Box<ns::S>* x', 'ns::Box<ns::S>*'],
  ])('keeps the complete type of a moved variable declared as %s', (parameter, type) => {
    expect(facts(`void run(${parameter}) { g(std::move(x)); }`)?.moves).toEqual({
      'std::move(x)': type,
    });
  });

  it('leaves a plain return type to the declaration', () => {
    expect(facts('S f(); int g();')).toBeUndefined();
  });

  it('drops the facts of an earlier version of the file', () => {
    extractParsedFile(cppProvider, 'void run() { g(make()); }', 'main.cpp');
    expect(facts('void run() { g(1); }')).toBeUndefined();
  });

  it('keeps nothing in memory once the facts are collected', () => {
    expect(facts('void run() { g(make()); }')?.calls).toEqual({ 'g(make())': ['make()'] });
    expect(collectCppCaptureSideChannel('main.cpp')?.argumentCalls).toBeUndefined();
  });
});
