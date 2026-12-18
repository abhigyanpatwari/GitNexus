import { describe, expect, it } from 'vitest';
import type { ParameterTypeClass } from 'gitnexus-shared';
import { csharpFrameworkDelegateArity } from '../../../../src/core/ingestion/languages/csharp/accessor-unwrap.js';
import { hasUnboundNamedArgument } from '../../../../src/core/ingestion/languages/csharp/arity.js';
import { concreteList } from '../../../../src/core/ingestion/languages/csharp/constructor-collections.js';
import { frameworkListRank } from '../../../../src/core/ingestion/languages/csharp/conversion-shapes.js';

describe('C# invocation evidence', () => {
  const route = { kind: 'index' } as const;
  it.each([
    ['System.Action', 0],
    ['global::System.Action?', 0],
    ['System.Action<string>', 1],
    ['global::System.Action<string>?', 1],
    ['System.Func<int, string>?', 1],
    ['global::System.Func<int>', 0],
    ['System.Func<int, string>', 1],
    ['System.Func', undefined],
    ['Action', undefined],
    ['User.Action', undefined],
  ] as const)('checks the declaration and arity of %s', (type, expected) => {
    expect(csharpFrameworkDelegateArity(type, route)).toBe(expected);
  });

  it('respects source shadows without hiding the global namespace', () => {
    const shadow = { ...route, hasDeclaration: (name: string) => name === 'System' };
    expect(csharpFrameworkDelegateArity('System.Action', shadow)).toBeUndefined();
    expect(csharpFrameworkDelegateArity('global::System.Action', shadow)).toBe(0);
    expect(
      csharpFrameworkDelegateArity('global::System.Action', {
        ...route,
        hasDeclaration: (name) => name === 'Action',
      }),
    ).toBeUndefined();
  });

  it('rejects conversion from a proven framework object and leaves source conversions open', () => {
    const source: ParameterTypeClass = {
      base: 'System.Object',
      cv: 'unknown',
      indirection: 'unknown',
      pointerDepth: 0,
    };
    const list = { ...source, base: concreteList, templateArguments: ['int'] };
    expect(frameworkListRank(source, list, 'List<int>', source.base)).toBeNull();
    expect(
      frameworkListRank({ ...source, typeIdentity: 'object' }, list, 'List<int>', source.base),
    ).toBe(Infinity);
  });

  it('only rejects unbound argument names with complete metadata', () => {
    const args = [{ name: '@x' }];
    expect(hasUnboundNamedArgument(args, ['value'], 1)).toBe(true);
    expect(hasUnboundNamedArgument(args, ['x'], 1)).toBe(false);
    expect(hasUnboundNamedArgument(args, ['value'], 2)).toBe(false);
    expect(hasUnboundNamedArgument(args, [''], 1)).toBe(false);
    expect(hasUnboundNamedArgument(args, undefined, 1)).toBe(false);
  });
});
