import { assert, expect, it } from 'vitest';
import { finalizeScopeModel } from '../../../../src/core/ingestion/finalize-orchestrator.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { goProvider } from '../../../../src/core/ingestion/languages/go.js';
import { refineGoImportedReferences } from '../../../../src/core/ingestion/languages/go/imported-references.js';
import {
  goReceiverHasMethod,
  registerGoIndexSources,
} from '../../../../src/core/ingestion/languages/go/index-constant.js';

it.each([true, false])('only demotes rejected generic calls (arity known: %s)', (known) => {
  const file = 'main.go';
  const input =
    'package p\nfunc F[T any](x, y T) T { return x }\nfunc g() { F[int](1, 2); F[int]() }';
  const parsed = extractParsedFile(goProvider, input, file);
  const def = parsed.localDefs.find((d) => d.qualifiedName === 'F');
  assert.isDefined(def);
  if (!known) {
    Object.assign(def, {
      parameterCount: undefined,
      requiredParameterCount: undefined,
      parameterTypes: undefined,
    });
  }
  const indexes = finalizeScopeModel([parsed]);
  const fileContents = new Map([[file, input]]);
  registerGoIndexSources(indexes, { fileContents }, [parsed]);
  const refined = refineGoImportedReferences([parsed], indexes, fileContents);
  const kinds = parsed.referenceSites
    .filter((site) => site.name === 'F')
    .map((site) => (refined.get(site) ?? site).kind);
  expect(kinds).toEqual(['call', known ? 'read' : 'call']);
});

it('separates generic conversions, function calls and invalid spreads even with comments', () => {
  const file = 'main.go';
  const input = `package p
type Box[T any] int
func One[T any](x T) T { return x }
func F[T any](x T, ys ...T) {}
func g(ys []int) {
  _ = Box[int](1)
  _ = One[int](1)
  F[int](ys... /* trailing */)
  F[int](0, ys... /* trailing */)
  F[int](ys... /* trailing */,)
  F[int](/* leading */ 0, ys...,)
}`;
  const parsed = extractParsedFile(goProvider, input, file);
  const indexes = finalizeScopeModel([parsed]);
  const fileContents = new Map([[file, input]]);
  registerGoIndexSources(indexes, { fileContents }, [parsed]);
  const refined = refineGoImportedReferences([parsed], indexes, fileContents);
  const sites = parsed.referenceSites
    .filter((site) => site.kind === 'call')
    .map((site) => [site.name, (refined.get(site) ?? site).kind]);
  expect(sites).toEqual([
    ['Box', 'type-reference'],
    ['One', 'call'],
    ['F', 'read'],
    ['F', 'call'],
    ['F', 'read'],
    ['F', 'call'],
  ]);
});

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
  assert.isDefined(key);
  assert.isDefined(pointer);
  expect.soft(goReceiverHasMethod(key, 'M', false, indexes)).toBe(true);
  expect.soft(goReceiverHasMethod(key, 'M', true, indexes)).toBe(true);
  expect.soft(goReceiverHasMethod(pointer, 'M', false, indexes)).toBe(false);
  expect.soft(goReceiverHasMethod(pointer, 'M', true, indexes)).toBe(true);
});
