import { expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';
import { edgeSet } from '../../fixture.js';

// Generic aliases require Go 1.24. Keep this product test runnable with the
// Go 1.23 oracle while checking each positive assignment with a newer SDK.
const genericAliases = useFixture('go-generic-signature-aliases', {
  'go.mod': `module example.test/aliases

go 1.24
`,
  'defs/defs.go': `package defs

type Token struct{}
type Check[T any] = func(Token, T) bool
type Pair[K, V any] = func(K, V)
`,
  'items/types.go': `package items

type T string
type Slice[T any] = []T
type Mapping[K comparable, V any] = map[K]Slice[V]
type Nested[U any] = Slice[Slice[U]]
`,
  'items/consumers.go': `package items

import d "example.test/aliases/defs"

type Token struct{}
type Store interface{ Save(Slice[int]) }
type Consumer struct{}
type Wrong struct{}

func (Consumer) Save([]int) {}
func (Wrong) Save([]T)      {}

type Batch interface{ Put(Mapping[string, int], Nested[byte], Slice[Token]) }
type Sink struct{}
type Different struct{}

func (Sink) Put(map[string][]int, [][]uint8, []Token)   {}
func (Different) Put(map[string][]int, [][]uint8, []d.Token) {}

type Validator interface{ Apply(d.Check[Token], d.Pair[string, int]) }
type Valid struct{}
type Swapped struct{}

func (Valid) Apply(func(d.Token, Token) bool, func(string, int))   {}
func (Swapped) Apply(func(Token, d.Token) bool, func(string, int)) {}

var _ Store = Consumer{}
var _ Batch = Sink{}
var _ Validator = Valid{}
`,
});

it('substitutes generic aliases with the type identities from each side of the alias', () => {
  const edges = getRelationships(genericAliases(), 'IMPLEMENTS').filter((edge) =>
    edge.rel.reason?.startsWith('go-structural-implements'),
  );
  expect(edgeSet(edges)).toEqual(['Consumer → Store', 'Sink → Batch', 'Valid → Validator']);
});
