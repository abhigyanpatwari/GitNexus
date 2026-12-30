import { expect, it } from 'vitest';
import { rustConstInteger } from '../../../../src/core/ingestion/languages/rust/integer-literal.js';

it('requires pointer-sized const arguments to agree across compilation targets', () => {
  const allow = () => true;
  expect(rustConstInteger('65535', 'usize', allow)).toBe('integer:65535');
  expect(rustConstInteger('65536', 'usize', allow)).toBeUndefined();
  expect(rustConstInteger('4294967296', 'usize', allow)).toBeUndefined();
  expect(rustConstInteger('-32768', 'isize', allow)).toBe('integer:-32768');
  expect(rustConstInteger('-32769', 'isize', allow)).toBeUndefined();
  expect(rustConstInteger('2147483648', 'isize', allow)).toBeUndefined();
  expect(rustConstInteger('4294967296', 'u32', allow)).toBe('integer:0');
  expect(rustConstInteger('4294967296', 'u64', allow)).toBe('integer:4294967296');
});
