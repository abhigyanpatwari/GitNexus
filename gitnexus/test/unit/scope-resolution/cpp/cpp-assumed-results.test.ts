import { describe, expect, it } from 'vitest';
import type { ParameterTypeClass } from 'gitnexus-shared';
import {
  assumedCppResult,
  cppTransformedType,
} from '../../../../src/core/ingestion/languages/cpp/assumed-results.js';

const atRange = { startLine: 1, startCol: 0, endLine: 1, endCol: 9 };
const resultOf = (
  namespace: string,
  name: string,
  explicit: readonly string[],
  argument?: Pick<ParameterTypeClass, 'base' | 'cv'> &
    Partial<Pick<ParameterTypeClass, 'indirection'>>,
) => {
  const argumentTypeClasses = argument && [
    { indirection: 'value' as const, pointerDepth: 0, ...argument },
  ];
  return assumedCppResult(namespace, name, explicit, {
    inScope: 'scope',
    atRange,
    argumentTypeClasses,
  });
};
const spelling = (...call: Parameters<typeof resultOf>) => {
  const result = resultOf(...call);
  return result && (result.declaredSpelling ?? result.rawName);
};

describe('C++ type transformations in a return type', () => {
  it.each([
    ['std::enable_if_t<std::is_class_v<T>, T*>', 'T*'],
    ['typename std::enable_if<(A > 1), T>::type', 'T'],
    ['typename ::std::decay<T>::type', 'T'],
    ['std::remove_reference_t<n::Box<T, U>>', 'n::Box<T, U>'],
  ])('reads %s as %s', (written, expected) => {
    expect(cppTransformedType(written)?.type).toBe(expected);
  });

  it.each([
    ['decay', 'const Dog&', 'Dog'],
    ['remove_cvref', 'const volatile Dog&&', 'Dog'],
    ['remove_cv', 'const Dog', 'Dog'],
    ['remove_cv', 'const Dog&', 'const Dog&'],
    ['remove_cv', 'const Dog* const', 'const Dog*'],
    ['remove_const', 'const volatile Dog', 'volatile Dog'],
    ['remove_volatile', 'Dog const volatile', 'const Dog'],
    ['remove_reference', 'const Dog&', 'const Dog'],
    ['add_const', 'Dog*', 'Dog* const'],
    ['add_const', 'Dog&', 'Dog&'],
    ['add_lvalue_reference', 'Dog&&', 'Dog&'],
    ['add_rvalue_reference', 'Dog&', 'Dog&'],
    ['add_rvalue_reference', 'Dog', 'Dog&&'],
    ['add_lvalue_reference', 'Dog[3]', 'Dog (&)[3]'],
    ['add_const', 'Dog[3]', 'const Dog[3]'],
    ['remove_const', 'Dog* const[3]', 'Dog*[3]'],
    ['decay', 'Dog (&)[3]', 'Dog*'],
    ['decay', 'Dog[2][3]', 'Dog (*)[3]'],
    ['decay', 'Dog()', 'Dog (*)()'],
  ])('applies %s to %s', (trait, type, expected) => {
    expect(cppTransformedType(`std::${trait}_t<T>`)?.apply?.(type)).toBe(expected);
  });

  it.each([
    'std::enable_if_t<P>',
    'std::enable_if<P, T>',
    'std::decay_t<T>::type',
    'std::add_pointer_t<T>',
    'std::conditional_t<P, T, U>',
    'Box<T>',
    'T',
  ])('does not guess the type of %s', (written) => {
    expect(cppTransformedType(written)).toBeUndefined();
  });
});

describe('C++ results of casts that are declared elsewhere', () => {
  it.each([
    ['std', 'any_cast', 'Dog', 'Dog'],
    ['std', 'any_cast', 'Dog*', 'Dog*'],
    ['lib', 'make', '_Dog', '_Dog'],
    ['std', 'launder', 'n::Dog', 'n::Dog*'],
    ['std', 'static_pointer_cast', 'const Dog', 'std::shared_ptr<const Dog>'],
    ['std', 'static_pointer_cast', 'Dog*', 'std::shared_ptr<Dog*>'],
    ['lib', 'make', 'Dog', 'Dog'],
  ])('types %s::%s<%s>() as %s', (namespace, name, argument, expected) => {
    expect(spelling(namespace, name, [argument])).toBe(expected);
  });

  it.each([
    ['none', 'Dog*'],
    ['const', 'const Dog*'],
  ] as const)('returns a pointer into an object with cv "%s" as %s', (cv, expected) => {
    expect(spelling('std', 'get_if', ['Dog'], { base: 'std::variant', cv })).toBe(expected);
  });

  it.each([
    ['Dog', 'none', 'Dog*'],
    ['Dog', 'const', 'const Dog*'],
    ['Dog*', 'none', 'Dog**'],
    ['Dog*', 'const', 'Dog* const*'],
  ] as const)(
    'returns any_cast<%s> of a pointer to an any with cv "%s" as %s',
    (type, cv, expected) => {
      const argument = { base: 'std::any', cv, indirection: 'pointer' } as const;
      expect(spelling('std', 'any_cast', [type], argument)).toBe(expected);
    },
  );

  it.each([
    ['none', 'Dog**'],
    ['const', 'Dog* const*'],
    ['unknown', undefined],
  ] as const)('returns a pointer to a pointer in an object with cv "%s" as %s', (cv, expected) => {
    expect(spelling('std', 'get_if', ['Dog*'], { base: 'std::variant', cv })).toBe(expected);
  });

  it('leaves it open whether a pointer into an unknown object is const', () => {
    const result = resultOf('std', 'get_if', ['n::Dog'], { base: 'unknown', cv: 'unknown' });
    expect(result?.rawName).toBe('n::Dog');
    expect(result?.declaredSpelling).toBeUndefined();
  });

  it.each([
    [['Dog', 'Cat'], 'Dog', 'Cat'],
    [['int', 'Cat'], 'int', 'Cat'],
    [['Cat', 'n::Dog'], 'n::Dog', 'Cat'],
    // The usual order is convert<From, To>(from).
    [['Dog', 'Cat'], 'unknown', 'Cat'],
  ])('takes the result of convert<%j>(%s) from the other argument', (explicit, base, expected) => {
    expect(spelling('lib', 'convert', explicit, { base, cv: 'none' })).toBe(expected);
  });

  it.each([0, 2])('does not guess between two classes with %i unknown arguments', (count) => {
    const argumentTypeClasses = Array.from({ length: count }, () => ({
      base: 'unknown',
      cv: 'unknown' as const,
      indirection: 'value' as const,
      pointerDepth: 0,
    }));
    const call = { inScope: 'scope', atRange, argumentTypeClasses };
    expect(assumedCppResult('lib', 'convert', ['Dog', 'Cat'], call)).toBeUndefined();
  });

  it.each([
    // A class of the standard library, not a function.
    ['std', 'unique_lock', 'Mutex'],
    ['::std', 'vector', 'Dog'],
    ['lib', 'make', 'Dog&'],
    ['lib', 'make', 'void(int)'],
    ['lib', 'make', '3'],
  ])('leaves %s::%s<%s>() unknown', (namespace, name, argument) => {
    expect(spelling(namespace, name, [argument])).toBeUndefined();
  });
});
