/**
 * PEP 673 `-> Self` return bindings: only typing's (or typing_extensions')
 * `Self` names the enclosing class, and that binding is receiver-relative.
 */
import { describe, expect, it } from 'vitest';
import { pythonProvider } from '../../../../src/core/ingestion/languages/python.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';

const makeReturn = (source: string) => {
  const parsed = extractParsedFile(pythonProvider, source, 'm.py');
  expect(parsed).toBeDefined();
  const ref = parsed?.scopes
    .map((scope) => scope.typeBindings.get('make'))
    .find((binding) => binding !== undefined);
  return { rawName: ref?.rawName, receiverRelative: ref?.receiverRelative };
};

const factory = (annotation: string) =>
  `class Factory:\n    def make(self) -> ${annotation}:\n        return self\n`;

describe('Python `-> Self` return bindings', () => {
  it.each([
    ['from typing import Self\n', 'Self'],
    ['from typing_extensions import Self\n', 'Self'],
    ['import typing\n', 'typing.Self'],
    ['from typing import Self\n', '"Self"'],
    [
      'try:\n    from typing import Self\nexcept ImportError:\n    from typing_extensions import Self\n',
      'Self',
    ],
    ['import typing as t\n', 't.Self'],
    ['import typing_extensions as te\n', 'te.Self'],
    ['from typing import Self as S\n', 'S'],
    ['from typing_extensions import Self as S\n', '"S"'],
    // Python allows white space around the dot.
    ['import typing\n', 'typing . Self'],
    ['import typing as t\n', 't\t.Self'],
    ['import typing\n', '"typing . Self"'],
  ])('binds typing Self to the receiver: %s%s', (imports, annotation) => {
    expect(makeReturn(imports + factory(annotation))).toEqual({
      rawName: 'Factory',
      receiverRelative: true,
    });
  });

  it.each([
    ['a project class declared in the module', `class Self:\n    pass\n\n`],
    ['a project class imported over the name', 'from shapes import Self\n'],
    [
      'typing Self shadowed by a module class',
      'from typing import Self\n\nclass Self:\n    pass\n',
    ],
    ['no binding at all', ''],
  ])('keeps `Self` as written for %s', (_label, prelude) => {
    expect(makeReturn(prelude + factory('Self'))).toEqual({
      rawName: 'Self',
      receiverRelative: undefined,
    });
  });

  it.each([
    ['a project module aliased like typing', 'import shapes as t\n', 't.Self'],
    ['a project `Self` imported under an alias', 'from shapes import Self as S\n', 'S'],
    [
      'a typing alias shadowed by a module class',
      'from typing import Self as S\n\nclass S:\n    pass\n',
      'S',
    ],
    ['a typing name other than `Self`', 'from typing import Any as S\n', 'S'],
    ['a member below `typing.Self`', 'import typing\n', 'typing.Self.extra'],
    ['a spaced project module aliased like typing', 'import shapes as t\n', 't . Self'],
    ['a spaced member below `typing.Self`', 'import typing\n', 'typing . Self . extra'],
  ])('keeps an aliased spelling as written for %s', (_label, prelude, annotation) => {
    expect(makeReturn(prelude + factory(annotation))).toEqual({
      rawName: annotation,
      receiverRelative: undefined,
    });
  });

  // Python evaluates an eager annotation at the `def`, so a later `Self = Other`
  // does not change it; a quoted or `from __future__` annotation is evaluated
  // after the module has run and sees the rebinding (`typing.get_type_hints`).
  it.each([
    ['an eager annotation, rebound after the def', '', 'Self', '\nSelf = Other\n', true],
    ['an eager annotation, rebound before the def', 'Self = Other\n', 'Self', '', false],
    ['a quoted annotation, rebound after the def', '', '"Self"', '\nSelf = Other\n', false],
    [
      'a `from __future__` annotation, rebound after the def',
      'from __future__ import annotations\n',
      'Self',
      '\nSelf = Other\n',
      false,
    ],
  ])(
    'reads typing Self where Python evaluates %s',
    (_label, prelude, annotation, after, relative) => {
      const imports = prelude.startsWith('from __future__')
        ? `${prelude}from typing import Self\n`
        : `from typing import Self\n${prelude}`;
      expect(makeReturn(imports + factory(annotation) + after)).toEqual(
        relative
          ? { rawName: 'Factory', receiverRelative: true }
          : { rawName: 'Self', receiverRelative: undefined },
      );
    },
  );

  // A function fixes its local names when it is compiled: a `Self` it binds
  // only after a nested class is unbound at that class's `def` (NameError), so
  // the module's typing `Self` is not read. A module or class body looks the
  // name up as it runs, so a binding there after the `def` is not seen.
  const nested = (before: string, after: string) =>
    `from typing import Self\n\ndef outer():\n${before}    class Factory:\n        def make(self) -> Self:\n            return self\n${after}`;

  it.each([
    ['binds `Self` after the class', '', '    Self = Other\n', false],
    [
      'imports typing `Self` before the class and rebinds it after',
      '    from typing import Self\n',
      '    Self = Other\n',
      true,
    ],
    ['does not bind `Self`', '', '    pass\n', true],
  ])(
    'reads typing Self in a class nested in a function that %s',
    (_label, before, after, relative) => {
      expect(makeReturn(nested(before, after))).toEqual(
        relative
          ? { rawName: 'Factory', receiverRelative: true }
          : { rawName: 'Self', receiverRelative: undefined },
      );
    },
  );

  it('reads typing Self past a class-body binding after the def', () => {
    expect(makeReturn(`from typing import Self\n${factory('Self')}    Self = Other\n`)).toEqual({
      rawName: 'Factory',
      receiverRelative: true,
    });
  });
});
