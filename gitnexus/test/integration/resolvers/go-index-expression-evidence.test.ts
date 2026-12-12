import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

const source = `package expressions
type Item struct{}
func (Item) Use() {}
type Tag string
type HasM struct{}
func (HasM) M() {}
type NoM struct{}
type PtrM struct{}
func (*PtrM) M() {}
type Key int
type Spec interface{ M() }
const Word = "s"
const Ordinal = 1.0
func Flag() bool { return true }
func Index() int { return 1 }
func GoodReturn(m map[bool]Item) { m[Flag()].Use() }
func BadReturn(m []Item) { m[Flag()].Use() }
func GoodIntegerReturn(m []Item) { m[Index()].Use() }
func GoodConversion(m map[Tag]Item) { m[Tag("x")].Use() }
func BadConversion(m []Item) { m[Tag("x")].Use() }
func BadClosure(m []Item) { m[func() int {return 1}].Use() }
func GoodClosure(m map[any]Item) { m[func() int {return 1}].Use() }
func GoodLiteral(m map[HasM]Item) { m[HasM{}].Use() }
func BadLiteral(m []Item) { m[HasM{}].Use() }
func BadSigned(m map[bool]Item,k bool) { m[-k].Use() }
func BadSignedLiteral(m map[string]Item) { m[-"s"].Use() }
func BadWord(m []Item) { m[Word].Use() }
func GoodWord(m map[string]Item) { m[Word].Use() }
func BadUntyped(m map[string]Item) { m[Ordinal].Use() }
func GoodUntyped(m []Item) { m[Ordinal].Use() }
func BadMissingMethod(m map[Spec]Item, k NoM) { m[k].Use() }
func GoodValue(m map[Spec]Item, k HasM) { m[k].Use() }
func BadPointerMethod(m map[Spec]Item, k PtrM) { m[k].Use() }
func GoodPointerMethod(m map[Spec]Item, k *PtrM) { m[k].Use() }
func BadGeneric[T comparable](m map[T]Item) { m[true].Use() }
func GoodGeneric[T ~bool](m map[T]Item) { m[true].Use() }
func BadTypeParam[T comparable](m []Item, k T) { m[k].Use() }
func GoodTypeParam[T ~int](m []Item, k T) { m[k].Use() }
`;
const result = useFixture(
  'go-index-expression-evidence',
  { 'expr.go': source },
  { skipGraphPhases: true },
);

it('checks the result types of written calls, conversions, literals and unary operators', () => {
  const graph = result();
  const calls = new Set(
    getRelationships(graph, 'CALLS')
      .filter(({ rel }) => rel.targetId === 'Method:expr.go:Item.Use#0')
      .map(({ source }) => source),
  );
  const declined = new Set(
    (graph.resolutionOutcomes ?? []).flatMap((entry) =>
      entry.kind === 'suppressed' &&
      entry.reason === 'receiver-unresolved' &&
      entry.name === 'Use' &&
      entry.siteKind === 'call'
        ? [entry.range.startLine]
        : [],
    ),
  );
  for (const name of [
    'GoodReturn',
    'GoodIntegerReturn',
    'GoodConversion',
    'GoodClosure',
    'GoodLiteral',
    'GoodWord',
    'GoodUntyped',
    'GoodValue',
    'GoodPointerMethod',
    'GoodGeneric',
    'GoodTypeParam',
  ])
    expect.soft(calls.has(name), name).toBe(true);
  for (const name of [
    'BadReturn',
    'BadConversion',
    'BadClosure',
    'BadLiteral',
    'BadSigned',
    'BadSignedLiteral',
    'BadWord',
    'BadUntyped',
    'BadMissingMethod',
    'BadPointerMethod',
    'BadGeneric',
    'BadTypeParam',
  ]) {
    expect.soft(calls.has(name), name).toBe(false);
    expect
      .soft(
        declined.has(
          source
            .split('\n')
            .findIndex(
              (line) => line.startsWith(`func ${name}(`) || line.startsWith(`func ${name}[`),
            ) + 1,
        ),
        name,
      )
      .toBe(true);
  }
});

const containers = `package containers
type Entry struct{}
func (Entry) Load() {}
type Entries []Entry
type Slots map[bool]Entry
type Embeds struct{ Entries }
const Width = 2
func Source[T comparable](v []Entry) []Entry { return v }
func Many[T any](head T, tail ...T) []Entry { return nil }
func Zero[T any](xs ...T) []Entry { return nil }
func GoodVariadic() { Many[int](1,2,3)[0].Load(); _ = Many[int](1,2,3)[0].Load }
func GoodZeroVariadic() { Zero[int]()[0].Load(); _ = Zero[int]()[0].Load }
func GoodSpread(xs []int) { Many[int](1,xs...)[0].Load(); _ = Many[int](1,xs...)[0].Load }
func BadMissing() { Many[int]()[0].Load(); _ = Many[int]()[0].Load }
func BadSpread(xs []int) { Many[int](1,2,xs...)[0].Load(); _ = Many[int](1,2,xs...)[0].Load }
func GoodNamed(v Entries) {v[0].Load(); _ = v[0].Load}
func BadNamed(v Entries) {v[true].Load(); _ = v[true].Load}
func GoodNamedMap(v Slots) {v[true].Load(); _ = v[true].Load}
func BadNamedMap(v Slots) {v[0].Load(); _ = v[0].Load}
func GoodArrayPointer(v *[2]Entry) {v[0].Load(); _ = v[0].Load}
func BadArrayPointer(v *[2]Entry) {v[2].Load(); _ = v[2].Load}
func BadEmbedded(v Embeds) {v[0].Load(); _ = v[0].Load}
func BadAny(v any) {v[0].Load(); _ = v[0].Load}
func BadPointer(v *Entry) {v[0].Load(); _ = v[0].Load}
func BadString(v string) {v[true].Load(); _ = v[true].Load}
func GoodReturn(v []Entry) {Source[int](v)[0].Load(); _ = Source[int](v)[0].Load}
func BadReturn(v []Entry) {Source[int](v)[true].Load(); _ = Source[int](v)[true].Load}
func GoodConstant(v []Entry) {v[Width-1].Load(); _ = v[Width-1].Load}
func BadConstant(v map[bool]Entry) {v[Width-1].Load(); _ = v[Width-1].Load}
type Holder[T comparable] struct{ Values map[T]Entry }
func GoodField[T comparable](h Holder[T], k T) { h.Values[k].Load(); _ = h.Values[k].Load }
func GoodConcreteField(h Holder[bool]) { h.Values[true].Load(); _ = h.Values[true].Load }
type Pair[T comparable] struct{ Value T }
func BadNestedField(h Holder[Pair[int]]) { h.Values[true].Load(); _ = h.Values[true].Load }
func BadConcreteField(h Holder[bool]) { h.Values["x"].Load(); _ = h.Values["x"].Load }
`;
const containerResult = useFixture(
  'go-index-container-types',
  { 'containers.go': containers },
  { skipGraphPhases: true },
);
it('checks named collections, pointers to arrays, compiler-known noncontainers and call results', () => {
  const data = containerResult();
  for (const kind of ['CALLS', 'ACCESSES'] as const) {
    const edges = new Set(
      getRelationships(data, kind)
        .filter(({ rel }) => rel.targetId === 'Method:containers.go:Entry.Load#0')
        .map(({ source }) => source),
    );
    for (const name of [
      'GoodNamed',
      'GoodNamedMap',
      'GoodArrayPointer',
      'GoodReturn',
      'GoodConstant',
      'GoodField',
      'GoodConcreteField',
      'GoodVariadic',
      'GoodZeroVariadic',
      'GoodSpread',
    ])
      expect.soft(edges.has(name), kind + ' ' + name).toBe(true);
    for (const name of [
      'BadNamed',
      'BadNamedMap',
      'BadArrayPointer',
      'BadEmbedded',
      'BadAny',
      'BadPointer',
      'BadString',
      'BadReturn',
      'BadConstant',
      'BadConcreteField',
      'BadNestedField',
      'BadMissing',
      'BadSpread',
    ])
      expect.soft(edges.has(name), kind + ' ' + name).toBe(false);
  }
  const refusals = new Set(
    (data.resolutionOutcomes ?? []).flatMap((entry) =>
      entry.kind === 'suppressed' &&
      entry.name === 'Load' &&
      entry.reason === 'receiver-unresolved' &&
      entry.siteKind === 'call'
        ? [entry.range.startLine]
        : [],
    ),
  );
  for (const [index, line] of containers.split('\n').entries())
    if (line.startsWith('func Bad')) expect.soft(refusals.has(index + 1), line).toBe(true);
});
