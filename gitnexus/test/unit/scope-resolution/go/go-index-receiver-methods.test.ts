import { expect, it } from 'vitest';
import { finalizeScopeModel } from '../../../../src/core/ingestion/finalize-orchestrator.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { goProvider } from '../../../../src/core/ingestion/languages/go.js';
import {
  goReceiverHasMethod,
  registerGoIndexSources,
} from '../../../../src/core/ingestion/languages/go/index-constant.js';

const source = `package main
type Required interface { M() int }
type Key[T any] int
type PointerKey[T any] int
func (k Key[
    T,
]) M() int { return int(k) }
func (k *PointerKey[
    T,
]) M() int { return int(*k) }
type Item struct{}
func (Item) Save() int { return 7 }
func Value(k Key[int], m map[Required]Item) int { return m[k].Save() }
func Pointer(k *PointerKey[int], m map[Required]Item) int { return m[k].Save() }
func main() {
    var k PointerKey[int]
    println(Value(1, nil), Pointer(&k, nil))
}
`;

it('preserves the method sets of multi-line generic receivers used as interface map keys', () => {
  const file = 'main.go';
  const parsed = extractParsedFile(goProvider, source, file);
  const indexes = finalizeScopeModel([parsed]);
  registerGoIndexSources(indexes, { fileContents: new Map([[file, source]]) }, [parsed]);
  const key = parsed.localDefs.find((def) => def.qualifiedName === 'Key');
  const pointer = parsed.localDefs.find((def) => def.qualifiedName === 'PointerKey');
  expect(key).toBeDefined();
  expect(pointer).toBeDefined();
  expect.soft(goReceiverHasMethod(key!, 'M', false, indexes)).toBe(true);
  expect.soft(goReceiverHasMethod(key!, 'M', true, indexes)).toBe(true);
  expect.soft(goReceiverHasMethod(pointer!, 'M', false, indexes)).toBe(false);
  expect.soft(goReceiverHasMethod(pointer!, 'M', true, indexes)).toBe(true);
});
