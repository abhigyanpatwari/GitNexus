import { describe, expect, it } from 'vitest';
import {
  decayedCppType,
  isCppReference,
  splitCppObjectCv,
  withCppObjectCv,
  withCppReference,
  withoutCppReference,
} from '../../../../src/core/ingestion/languages/cpp/type-qualifiers.js';

// The expected types are those of Clang for the trait named in each description.
describe('C++ qualifiers of a written type', () => {
  it.each([
    ['const Dog', 'Dog', 'const'],
    ['Dog const volatile', 'Dog', 'const volatile'],
    ['const Dog*', 'const Dog*', 'none'],
    ['const Dog* const', 'const Dog*', 'const'],
    ['constant', 'constant', 'none'],
    ['const Dog[3]', 'Dog[3]', 'const'],
    ['Dog const[3]', 'Dog[3]', 'const'],
    ['Dog* const[2][3]', 'Dog*[2][3]', 'const'],
    ['const Dog (*)[3]', 'const Dog (*)[3]', 'none'],
    ['const Dog (* const)[3]', 'const Dog (*)[3]', 'const'],
    ['const Dog* (*)()', 'const Dog* (*)()', 'none'],
    ['const Dog()', 'const Dog()', 'none'],
    ['Box<const Dog[3]>', 'Box<const Dog[3]>', 'none'],
  ] as const)('remove_cv splits %s into %s and %s', (written, type, cv) => {
    expect(splitCppObjectCv(written)).toEqual({ type, cv });
  });

  it.each([
    ['Dog', 'const Dog'],
    ['Dog*', 'Dog* const'],
    ['Dog[3]', 'const Dog[3]'],
    ['Dog*[3]', 'Dog* const[3]'],
    ['Dog (*)[3]', 'Dog (* const)[3]'],
    ['Dog (*)(int)', 'Dog (* const)(int)'],
    ['Dog(int)', 'Dog(int)'],
  ])('add_const turns %s into %s', (type, expected) => {
    expect(withCppObjectCv(type, 'const')).toBe(expected);
  });

  it.each([
    ['Dog&', 'Dog'],
    ['Dog* const&&', 'Dog* const'],
    ['Dog (&)[3]', 'Dog[3]'],
    ['const Dog (&&)[2][3]', 'const Dog[2][3]'],
    ['Dog (&)(int)', 'Dog(int)'],
    ['Dog (*&)(int)', 'Dog (*)(int)'],
  ])('remove_reference turns %s into %s', (type, expected) => {
    expect(isCppReference(type)).toBe(true);
    expect(withoutCppReference(type)).toBe(expected);
  });

  it.each(['Dog', 'Dog[3]', 'Dog&(int)', 'Box<Dog (&)[3]>', 'Dog (*)(Dog&)'])(
    'remove_reference keeps %s',
    (type) => {
      expect(isCppReference(type)).toBe(false);
      expect(withoutCppReference(type)).toBe(type);
    },
  );

  it.each([
    ['Dog', 'Dog&'],
    ['Dog*', 'Dog*&'],
    ['Dog[3]', 'Dog (&)[3]'],
    ['Dog(int)', 'Dog (&)(int)'],
    ['Dog (*)[3]', 'Dog (*&)[3]'],
  ])('add_lvalue_reference turns %s into %s', (type, expected) => {
    expect(withCppReference(type, '&')).toBe(expected);
  });

  it.each([
    ['const Dog&', 'Dog'],
    ['Dog* const', 'Dog*'],
    ['Dog[]', 'Dog*'],
    ['const Dog[3]', 'const Dog*'],
    ['Dog const[3]', 'Dog const*'],
    ['Dog* const[3]', 'Dog* const*'],
    ['Dog (&)[3]', 'Dog*'],
    ['Dog[2][3]', 'Dog (*)[3]'],
    ['Dog[2][N[0]][4]', 'Dog (*)[N[0]][4]'],
    ['Dog()', 'Dog (*)()'],
    ['Dog (&)(int)', 'Dog (*)(int)'],
    ['Dog(void (*)(int))', 'Dog(void (*)(int))'],
    ['Dog (* const)[3]', 'Dog (*)[3]'],
    ['Dog (Cat::* const)(int)', 'Dog (Cat::*)(int)'],
    ['decltype(dog)', 'decltype(dog)'],
    ['Box<Dog[3]>', 'Box<Dog[3]>'],
  ])('decay turns %s into %s', (type, expected) => {
    expect(decayedCppType(type)).toBe(expected);
  });
});
