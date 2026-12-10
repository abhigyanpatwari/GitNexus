/**
 * The identity of a vector parameter keeps the element spelling that overload
 * normalization would otherwise merge. The element is a plain word list; any
 * other spelling keeps no identity. The expectations were recorded from the
 * regular expression `^std::vector\s*<\s*([\w ]+?)\s*>$` that this scan replaced.
 */
import { describe, expect, it } from 'vitest';
import { classifyCppParameterType } from '../../src/core/ingestion/languages/cpp/arity-metadata.js';

describe('std::vector element identity', () => {
  it.each([
    ['std::vector<int>', 'std::vector<int>'],
    ['std::vector<long>', 'std::vector<long>'],
    ['std::vector<unsigned long>', 'std::vector<unsigned long>'],
    ['std::vector<long unsigned int>', 'std::vector<unsigned long>'],
    ['std::vector<short int>', 'std::vector<short>'],
    ['std::vector<double>', 'std::vector<double>'],
    ['std::vector<float>', 'std::vector<float>'],
    ['std::vector<Widget>', 'std::vector<Widget>'],
    ['std::vector< int >', 'std::vector<int>'],
    ['std::vector <int>', 'std::vector<int>'],
    ['std::vector<  unsigned   char  >', 'std::vector<unsigned char>'],
    ['const std::vector<int>&', 'std::vector<int>'],
    ['std::vector<int>*', 'std::vector<int>'],
    ['std::vector<std::string>', undefined],
    // The pointer is stripped from the written type before its spelling is read.
    ['std::vector<int*>', 'std::vector<int>'],
    ['std::vector<int, Alloc>', undefined],
    ['std::vector<std::vector<int>>', undefined],
    ['std::vector<>', undefined],
    ['std::vector< >', 'std::vector<>'],
    ['std::vector<   >', 'std::vector<>'],
    ['std::vector<\t>', 'std::vector<>'],
    ['std::vector<\tint>', 'std::vector<int>'],
    ['std::vector<in\tt>', 'std::vector<in t>'],
    ['std::vectorX<int>', undefined],
    ['std::vector', undefined],
    ['std::vector<int', undefined],
    ['std::vector<int>>', undefined],
    ['std::vector<int>x', undefined],
    ['std::vector<a-b>', undefined],
  ])('%s', (rawType, identity) => {
    expect(classifyCppParameterType(rawType).typeIdentity).toBe(identity);
  });
});
