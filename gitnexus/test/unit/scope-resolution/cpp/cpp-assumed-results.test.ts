import { describe, expect, it } from 'vitest';
import {
  assumedCppResult,
  cppTransformedType,
} from '../../../../src/core/ingestion/languages/cpp/assumed-results.js';

const spelling = (namespace: string, name: string, argument: string) => {
  const result = assumedCppResult(namespace, name, argument, 'scope', undefined);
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
    ['remove_volatile', 'Dog const volatile', 'Dog const'],
    ['remove_reference', 'const Dog&', 'const Dog'],
    ['add_const', 'Dog*', 'Dog* const'],
    ['add_const', 'Dog&', 'Dog&'],
    ['add_lvalue_reference', 'Dog&&', 'Dog&'],
    ['add_rvalue_reference', 'Dog&', 'Dog&'],
    ['add_rvalue_reference', 'Dog', 'Dog&&'],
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
    ['std', 'get_if', 'n::Dog', 'n::Dog*'],
    ['std', 'get_if', 'Dog*', 'Dog**'],
    ['std', 'static_pointer_cast', 'const Dog', 'std::shared_ptr<const Dog>'],
    ['std', 'static_pointer_cast', 'Dog*', 'std::shared_ptr<Dog*>'],
    ['lib', 'make', 'Dog', 'Dog'],
  ])('types %s::%s<%s>() as %s', (namespace, name, argument, expected) => {
    expect(spelling(namespace, name, argument)).toBe(expected);
  });

  it.each([
    // A class of the standard library, not a function.
    ['std', 'unique_lock', 'Mutex'],
    ['::std', 'vector', 'Dog'],
    ['lib', 'make', 'Dog&'],
    ['lib', 'make', 'void(int)'],
    ['lib', 'make', '3'],
  ])('leaves %s::%s<%s>() unknown', (namespace, name, argument) => {
    expect(spelling(namespace, name, argument)).toBeUndefined();
  });
});
