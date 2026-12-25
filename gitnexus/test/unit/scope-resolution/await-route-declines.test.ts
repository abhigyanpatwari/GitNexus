/**
 * Both the parser and the scope resolver must agree on whole-wrapper
 * bindings. An unrelated wrapper must never supply an await result.
 * The worker tests also check declaration shadowing before this route.
 */
import { describe, it, expect } from 'vitest';
import { providers } from '../../../src/core/ingestion/languages/index.js';
import { SCOPE_RESOLVERS } from '../../../src/core/ingestion/scope-resolution/pipeline/registry.js';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';

// [spelling, Dart result, JavaScript family result]. Other providers
// must decline every spelling, including the new positive examples.
const WRAPPER_SPELLINGS = [
  ['Future<User>', 'User', undefined],
  ['FutureOr<User>', 'User', undefined],
  ['Promise<User>', undefined, 'User'],
  ['PromiseLike<User>', undefined, 'User'],
  ['Promise<PromiseLike<models.User>>', undefined, 'models.User'],
  ['Promise<One, Two>', undefined, undefined],
  ['Task<User>', undefined, undefined],
  ['User', undefined, undefined],
  ['List<User>', undefined, undefined],
  ['models.User', undefined, undefined],
  ['models.Promise<User>', undefined, undefined],
] as const;

function checkAwaitRoute(
  language: SupportedLanguages,
  resolve: (type: string) => string | undefined,
) {
  const promise =
    language === SupportedLanguages.JavaScript ||
    language === SupportedLanguages.TypeScript ||
    language === SupportedLanguages.Vue;
  for (const [spelling, futureResult, promiseResult] of WRAPPER_SPELLINGS) {
    const expected =
      language === SupportedLanguages.Dart ? futureResult : promise ? promiseResult : undefined;
    expect(resolve(spelling), spelling).toBe(expected);
  }
}

describe('elementTypeOf unwraps only the supported awaitables', () => {
  it.each(Object.keys(providers) as SupportedLanguages[])('%s provider', (language) => {
    checkAwaitRoute(language, (type) =>
      providers[language].elementTypeOf?.(type, { kind: 'await' }),
    );
  });

  it.each([...SCOPE_RESOLVERS.keys()])('%s scope resolver', (language) => {
    const resolver = SCOPE_RESOLVERS.get(language);
    checkAwaitRoute(language, (type) => resolver?.elementTypeOf?.(type, { kind: 'await' }));
  });
});
