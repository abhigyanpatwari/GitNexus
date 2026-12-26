import { readFileSync } from 'node:fs';
import { describe, expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';

const fixtureText = (name: string): string =>
  readFileSync(
    new URL(`../../../../../test/fixtures/cpp-temporary-lookup/${name}`, import.meta.url),
    'utf8',
  );

// names.cpp includes factory.hpp, which declares the function `Imported()`. g++ -std=c++20
// accepts the pair: `Imported()` calls the header's function, and the struct of that name
// in `unrelated` is not visible at global scope. Only the whole pipeline follows the include.
describe('C++ call spelled like a class, declared in an included header', () => {
  const fixture = useFixture(
    'cpp-temporary-lookup',
    { 'names.cpp': fixtureText('names.cpp'), 'factory.hpp': fixtureText('factory.hpp') },
    { skipGraphPhases: true },
  );

  it('links the call to the header function and not to the same-named struct', () => {
    const result = fixture();
    const targets = getRelationships(result, 'CALLS')
      .filter((edge) => edge.source === 'fromHeader' && edge.target === 'Imported')
      .map((edge) => {
        const node = result.graph.getNode(edge.rel.targetId);
        return [node?.label, node?.properties.filePath];
      });
    expect(targets).toEqual([['Function', 'factory.hpp']]);
  });
});
