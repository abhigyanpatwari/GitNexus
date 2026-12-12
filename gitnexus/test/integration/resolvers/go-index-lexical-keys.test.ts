import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

const packages = useFixture(
  'go-index-lexical-keys',
  {
    'go.mod': 'module example.org/keys\n\ngo 1.23\n',
    'other/box.go': `package other
type Record struct{}
func (Record) Save() {}
type Box[T ~int] struct { Rows map[T]Record }
`,
    'foreign/value.go': `package foreign
type Foreign struct{}
func (Foreign) match() {}
func (Foreign) Match() {}
type ForeignKey interface{ match() }
`,
    'use/use.go': `package use
import . "example.org/keys/foreign"
import other "example.org/keys/other"
type Key int
type Value struct{}
func (Value) Store() {}
func (Value) match() {}
type Private interface { match() }
type Public interface { Match() }
const Width = 3
func GoodValue(m map[Private]Value, k Value) { m[k].Store() }
func GoodPointer(m map[Private]Value, k *Value) { m[k].Store() }
func GoodExport(m map[Public]Value, k Foreign) { m[k].Store() }
func GoodSamePackage(m map[ForeignKey]Value, k Foreign) { m[k].Store() }
func BadUnexported(m map[Private]Value, k Foreign) { m[k].Store() }
func BadInterface(m map[Private]Value, k ForeignKey) { m[k].Store() }
func GoodLength(m map[int]Value, s string) { m[len(s)].Store() }
func BadLength(m map[uint8]Value, s string) { m[len(s)].Store() }
func BadCapacity(m map[Key]Value, s []int) { m[cap(s)].Store() }
func GoodBound() { const Width = Width; var m [Width]Value; m[2].Store() }
func BadBound() { const Width = Width; var m [Width]Value; m[3].Store() }
func GoodShadow(m map[int]Value, s string) { type int string; m[len(s)].Store() }
func GoodQualified(b other.Box[Key], k Key) { b.Rows[k].Save(); _ = b.Rows[k].Save }
func BadQualified(b other.Box[Key], k int) { b.Rows[k].Save(); _ = b.Rows[k].Save }
func GoodSpaced(b *other.Box [Key], k Key) { b.Rows[k].Save(); _ = b.Rows[k].Save }
func BadSpaced(b *other.Box [Key], k int) { b.Rows[k].Save(); _ = b.Rows[k].Save }
`,
    'shadow/use.go': `package shadow
type Local struct{}
func (Local) Write() {}
func len(s string) bool { return s != "" }
func GoodRedeclared(m map[bool]Local, s string) { m[len(s)].Write() }
func BadRedeclared(m map[int]Local, s string) { m[len(s)].Write() }
`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('resolves builtins, local constant initializers and unexported methods at their declaration sites', () => {
  const calls = getRelationships(packages(), 'CALLS');
  const sources = (target: string) =>
    calls
      .filter((e) => e.target === target)
      .map((e) => e.source)
      .sort();
  expect
    .soft(sources('Store'))
    .toEqual([
      'GoodBound',
      'GoodExport',
      'GoodLength',
      'GoodPointer',
      'GoodSamePackage',
      'GoodShadow',
      'GoodValue',
    ]);
  expect.soft(sources('Write')).toEqual(['GoodRedeclared']);
});

it.each(['CALLS', 'ACCESSES'] as const)('checks qualified generic field keys for %s', (kind) => {
  const edges = getRelationships(packages(), kind).filter((e) => e.target === 'Save');
  expect(edges.map((e) => e.source).sort()).toEqual(['GoodQualified', 'GoodSpaced']);
});
