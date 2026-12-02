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
  ])('keeps an aliased spelling as written for %s', (_label, prelude, annotation) => {
    expect(makeReturn(prelude + factory(annotation))).toEqual({
      rawName: annotation,
      receiverRelative: undefined,
    });
  });
});
