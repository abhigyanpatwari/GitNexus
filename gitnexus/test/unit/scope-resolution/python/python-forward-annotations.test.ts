/**
 * Which Python parameter/return annotations are read with no source position
 * (`@type.lookup-deferred`). Only a deferred annotation — a string, or any
 * annotation under `from __future__ import annotations` — may see a name bound
 * after the `def`, and only the name the resolver looks up decides it.
 */
import { describe, expect, it, vi } from 'vitest';
import { emitPythonScopeCaptures } from '../../../../src/core/ingestion/languages/python/captures.js';
import { pythonProvider } from '../../../../src/core/ingestion/languages/python.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';

const counter = vi.hoisted(() => ({ nameReads: 0 }));

// Count every read of a reconciled claim's name, to prove the forward-reference
// check indexes each environment's claims once instead of rescanning them.
vi.mock(
  '../../../../src/core/ingestion/languages/python/import-claims.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('../../../../src/core/ingestion/languages/python/import-claims.js')
      >();
    return {
      ...actual,
      reconcilePythonImportClaims: (
        ...args: Parameters<typeof actual.reconcilePythonImportClaims>
      ) =>
        actual.reconcilePythonImportClaims(...args).map(({ name, ...rest }) => ({
          get name() {
            counter.nameReads++;
            return name;
          },
          ...rest,
        })),
    };
  },
);

const deferred = (source: string, boundName: string): boolean => {
  const match = emitPythonScopeCaptures(source, 'm.py').find(
    (m) =>
      m['@type-binding.name']?.text === boundName &&
      (m['@type-binding.parameter'] !== undefined || m['@type-binding.return'] !== undefined),
  );
  expect(match).toBeDefined();
  return match?.['@type.lookup-deferred'] !== undefined;
};

describe('Python forward-annotation deferral', () => {
  it.each([
    {
      label: 'a quoted Unicode class declared later',
      source: 'def use(x: "Étoile"): return x.finish()\n\nclass Étoile:\n    pass\n',
      expected: true,
    },
    {
      label: 'a quoted Unicode class declared earlier',
      source: 'class Étoile:\n    pass\n\ndef use(x: "Étoile"): return x.finish()\n',
      expected: false,
    },
    {
      label: "a quoted method annotation naming the method's own class",
      source: 'class Service:\n    def clone(self, x: "Service"): return x\n',
      expected: true,
    },
    {
      label: 'an unquoted method annotation with a later class-local rebinding',
      source:
        'from settings import Config\n\nclass Service:\n    def configure(self, x: Config): return x\n\n    class Config:\n        pass\n',
      expected: false,
    },
    {
      label: 'an unquoted dotted annotation whose member name is bound later',
      source: 'import models\n\ndef use(x: models.User): return x\n\nclass User:\n    pass\n',
      expected: false,
    },
    {
      label: 'a quoted generic whose base is already bound and whose argument is later',
      source:
        'class Config:\n    pass\n\ndef read(x: "Config[Later]"): return x\n\nclass Later:\n    pass\n',
      expected: false,
    },
    {
      label: 'a quoted container whose item type is declared later',
      source: 'def read(x: "list[Later]"): return x\n\nclass Later:\n    pass\n',
      expected: true,
    },
    {
      label: 'a quoted annotation whose import is rebound after the def',
      source:
        'from settings import Config\n\ndef read(x: "Config"): return x\n\nclass Config:\n    pass\n',
      expected: true,
    },
    {
      label: 'a quoted generic whose already-bound base is rebound after the def',
      source:
        'class Config:\n    pass\n\ndef read(x: "Config[Later]"): return x\n\nclass Later:\n    pass\n\nclass Config:\n    pass\n',
      expected: true,
    },
    {
      label: 'an unquoted import rebound after the def under from __future__ import annotations',
      source:
        'from __future__ import annotations\nfrom settings import Config\n\ndef read(x: Config): return x\n\nclass Config:\n    pass\n',
      expected: true,
    },
    {
      label: 'an unquoted import rebound after the def',
      source:
        'from settings import Config\n\ndef read(x: Config): return x\n\nclass Config:\n    pass\n',
      expected: false,
    },
    {
      label: 'an unquoted later class under from __future__ import annotations',
      source:
        'from __future__ import annotations\n\ndef use(x: Report): return x\n\nclass Report:\n    pass\n',
      expected: true,
    },
    {
      // #4483: the arms exclude each other, so the rebinding never runs after the def.
      label: "a quoted annotation in a later arm than a parameter's rebinding",
      source:
        'def outer(Config, c):\n    if c:\n        Config = Other\n    else:\n        def inner(x: "Config"): return x\n    return Config\n',
      expected: false,
    },
    {
      // #4483: a later iteration can run the rebinding after the def.
      label: "a quoted annotation in a later arm than a parameter's rebinding, in a loop",
      source:
        'def outer(Config, xs):\n    for c in xs:\n        if c:\n            Config = Other\n        else:\n            def inner(x: "Config"): return x\n    return Config\n',
      expected: true,
    },
    {
      label: "a quoted annotation in a later arm than a parameter's rebinding that returns",
      source:
        'def outer(Config, c):\n    if c:\n        Config = Other\n        return Config\n    else:\n        def inner(x: "Config"): return x\n    return Config\n',
      expected: false,
    },
    {
      // #4483: the `break` hides the rebinding at the def until the loop ends,
      // but a later iteration still runs it after the def.
      label: "a quoted annotation after a parameter's rebinding that breaks, in a loop",
      source:
        'def outer(Config, xs):\n    for c in xs:\n        if c:\n            Config = Other\n            break\n        def inner(x: "Config"): return x\n    return inner\n',
      expected: true,
    },
    {
      label:
        "a quoted annotation in a later arm than a parameter's rebinding that returns, in a loop",
      source:
        'def outer(Config, c):\n    while True:\n        if c:\n            Config = Other\n            return inner\n        else:\n            def inner(x: "Config"): return x\n',
      expected: true,
    },
  ])('$label: deferred=$expected (case %#)', ({ source, expected }) => {
    expect(deferred(source, 'x')).toBe(expected);
  });

  it.each([
    ['"Later"', false],
    ['Later', true],
  ])('gives the type binding of x: %s a lookup position: %s', (annotation, positioned) => {
    const parsed = extractParsedFile(
      pythonProvider,
      `def use(x: ${annotation}): return x\n\nclass Later:\n    pass\n`,
      'm.py',
    );
    const ref = parsed?.scopes
      .map((scope) => scope.typeBindings.get('x'))
      .find((binding) => binding !== undefined);
    expect(ref?.rawName).toBe('Later');
    expect(ref?.lookupPosition !== undefined).toBe(positioned);
  });

  it.each([50, 100, 200])(
    'reads claim names linearly for %i forward-annotated functions',
    (count) => {
      const source =
        Array.from({ length: count }, (_, i) => `def f${i}(x: "Later"): return x\n`).join('') +
        'class Later:\n    pass\n';
      counter.nameReads = 0;
      const matches = emitPythonScopeCaptures(source, 'm.py');
      expect(matches.filter((m) => m['@type.lookup-deferred'] !== undefined)).toHaveLength(count);
      // Rescanning the module's claims per annotation read count * (count + 1) names.
      expect(counter.nameReads).toBeLessThanOrEqual(4 * count + 16);
    },
  );
});
