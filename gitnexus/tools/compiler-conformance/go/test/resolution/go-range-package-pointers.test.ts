import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

const model = `package model

type Item struct{ Parent *Item }

func (i *Item) Save()       {}
func (i *Item) Next() *Item { return i }

type Box[T any] struct{ Value T }

func (b *Box[T]) Save() {}

type Saver interface{ Save() }
`;

// The local Item must never be selected for model.Item.
const main = `package main

import "example.com/app/model"

type Item struct{}

func (i *Item) Save() {}

func slice(xs []*model.Item)                 { for _, v := range xs { v.Save() } }
func array(xs [3]*model.Item)                { for _, v := range xs { v.Save() } }
func arrayPointer(xs *[3]*model.Item)        { for _, v := range xs { v.Save() } }
func variadic(xs ...*model.Item)             { for _, v := range xs { v.Save() } }
func channel(xs chan *model.Item)            { for v := range xs { v.Save() } }
func mapValue(xs map[string]*model.Item)     { for _, v := range xs { v.Save() } }
func mapKey(xs map[*model.Item]int)          { for v := range xs { v.Save() } }
func nested(xs [][]*model.Item)              { for _, ys := range xs { for _, v := range ys { v.Save() } } }
func nestedMap(xs map[string][]*model.Item)  { for _, ys := range xs { for _, v := range ys { v.Save() } } }
func made()                                  { xs := make([]*model.Item, 1); for _, v := range xs { v.Save() } }
func literal()                               { xs := []*model.Item{{}}; for _, v := range xs { v.Save() } }
func declared()                              { var xs []*model.Item; for _, v := range xs { v.Save() } }
func copied(xs []*model.Item)                { for _, v := range xs { w := v; w.Save() } }
func closure(xs []*model.Item)               { for _, v := range xs { func() { v.Save() }() } }
func field(xs []*model.Item)                 { for _, v := range xs { v.Parent.Save() } }
func chained(xs []*model.Item)               { for _, v := range xs { v.Next().Save() } }
func shadowedPackage(model []*model.Item)    { for _, v := range model { v.Save() } }
func generic(xs []*model.Box[int])           { for _, v := range xs { v.Save() } }

func samePackage(xs []*Item)                 { for _, v := range xs { v.Save() } }
func redeclared(xs []*model.Item)            { for _, v := range xs { v := &Item{}; v.Save() } }

func doublePointer(xs []**model.Item)        { for _, v := range xs { v.Save() } }
func interfacePointer(xs []*model.Saver)     { for _, v := range xs { v.Save() } }
func slicePointer(xs []*[]*model.Item)       { for _, v := range xs { v.Save() } }
func unknownType(xs []*model.Missing)        { for _, v := range xs { v.Save() } }

func main() {}
`;

describe('Go range over pointers to the types of another package', () => {
  const graph = useFixture(
    'go-range-package-pointers',
    { 'go.mod': 'module example.com/app\n\ngo 1.22\n', 'main.go': main, 'model/model.go': model },
    { skipGraphPhases: true },
  );
  const saved = (caller: string) =>
    getRelationships(graph(), 'CALLS')
      .filter((edge) => edge.source === caller && edge.target === 'Save')
      .map((edge) => edge.rel.targetId);

  it.each([
    'slice',
    'array',
    'arrayPointer',
    'variadic',
    'channel',
    'mapValue',
    'mapKey',
    'nested',
    'nestedMap',
    'made',
    'literal',
    'declared',
    'copied',
    'closure',
    'field',
    'chained',
    'shadowedPackage',
  ])('links the method of the imported type in %s', (caller) => {
    expect(saved(caller)).toEqual(['Method:model/model.go:Item.Save#0']);
  });

  it('links the method of an imported generic type', () => {
    expect(saved('generic')).toEqual(['Method:model/model.go:Box[T].Save#0']);
  });

  it.each(['samePackage', 'redeclared'])('links the method of the local type in %s', (caller) => {
    expect(saved(caller)).toEqual(['Method:main.go:Item.Save#0']);
  });

  it.each(['doublePointer', 'interfacePointer', 'slicePointer', 'unknownType'])(
    'links nothing in %s',
    (caller) => {
      expect(saved(caller)).toEqual([]);
    },
  );
});
