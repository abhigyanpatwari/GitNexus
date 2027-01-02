import { describe, expect, it } from 'vitest';
import { emitPythonScopeCaptures } from '../../../../src/core/ingestion/languages/python/captures.js';

/** `name type` for every type binding that an unpacking assignment produced. */
function unpackBindings(source: string): string[] {
  return emitPythonScopeCaptures(source, 'app.py').flatMap((match) => {
    const name = match['@type-binding.name'];
    if (name === undefined || match['@type-binding.constructor'] === undefined) return [];
    return [`${name.text} ${match['@type-binding.type']?.text}`];
  });
}

describe('Python unpacking assignment of calls', () => {
  it('binds both targets with or without a comment between the calls', () => {
    const split = `x, y = (Repo(),
        Other())
`;
    const commented = `x, y = (Repo(),  # first result
        Other())
`;
    expect(unpackBindings(split)).toEqual(['x Repo', 'y Other']);
    expect(unpackBindings(commented)).toEqual(['x Repo', 'y Other']);
    expect(unpackBindings(`[x, y, z] = [Repo(),  # a\n    Other(),  # b\n    Repo()]\n`)).toEqual([
      'x Repo',
      'y Other',
      'z Repo',
    ]);
  });

  it('still binds nothing when a value is not a call or the widths differ', () => {
    expect(unpackBindings(`x, y = (Repo(),  # first result\n        None)\n`)).toEqual([]);
    expect(unpackBindings(`x, y = (None,  # first result\n        Repo())\n`)).toEqual([]);
    expect(unpackBindings(`x, y = (Repo(),  # c\n        Other(), Repo())\n`)).toEqual([]);
  });
});
