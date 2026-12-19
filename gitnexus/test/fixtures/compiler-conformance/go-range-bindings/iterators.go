package rangebindings

import walk "iter"

func Library(one walk.Seq[*Item], two walk.Seq2[Key, /* value */ *Item]) {
	for single := range one {
		single.Mark()
	}
	for pairKey, pairValue := range two {
		pairKey.Mark()
		pairValue.Mark()
	}
}

func Values() func(func(*Item) bool) { return nil }

func FromFactory() {
	for produced := range Values() {
		produced.Mark()
	}
}

func FromSibling(ch Stream) {
	for sibling := range ch {
		sibling.Mark()
	}
	for shared := range Shared {
		shared.Mark()
	}
}

type Source struct{}
type Other struct{}

func (Source) Iter(yield func(*Item) bool) {}
func (*Other) Iter(yield func(Key) bool)   {}

func FromMethods(source Source, other *Other) {
	for methodItem := range source.Iter {
		methodItem.Mark()
	}
	for methodKey := range other.Iter {
		methodKey.Mark()
	}
}
