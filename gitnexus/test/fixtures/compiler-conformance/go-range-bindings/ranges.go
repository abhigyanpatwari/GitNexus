package rangebindings

type Item struct{}
type Key struct{}
type Count int16
type Stream <-chan *Item
type Entries func(func(Key, *Item) (ok bool))
type Accepted = bool

var Shared chan Key

func (*Item) Mark()  {}
func (Key) Mark()    {}
func (Count) Mark()  {}
func (Stream) Mark() {}

func Channels(both chan *Item, receive <-chan Item, named Stream) {
	for bidirectional := range both {
		bidirectional.Mark()
	}
	for received := range receive {
		received.Mark()
	}
	for element := range named {
		element.Mark()
	}
	queue := make(chan Item)
	for made := range queue {
		made.Mark()
	}
}

func Collections(table map[Key]*Item, list []Item, array *[3]Item) {
	for key := range table {
		key.Mark()
	}
	for mapKey, mapValue := range table {
		mapKey.Mark()
		mapValue.Mark()
	}
	for index, sliceValue := range list {
		var _ int = index
		sliceValue.Mark()
	}
	for offset, arrayValue := range array {
		var _ int = offset
		arrayValue.Mark()
	}
}

func Scalars(limit uint16, count Count, text string) {
	for integer := range limit {
		var _ uint16 = integer
	}
	for number := range count {
		number.Mark()
	}
	for literal := range 3 {
		var _ int = literal
	}
	for position, character := range text {
		var _ int = position
		var _ rune = character
	}
	for _, quoted := range "é" {
		var _ rune = quoted
	}
}

func Nested(groups [][]Item, ch chan Key) {
	var outer interface{} = ch
	for outer = range ch {
		var _ interface{} = outer
	}
	for _, batch := range groups {
		for _, member := range batch {
			member.Mark()
		}
	}
}

func Sequence(yield func(Key, *Item) Accepted) {}

func Iterators(one func(func(*Item) bool), named Entries) {
	for yielded := range one {
		yielded.Mark()
	}
	for entryKey, entryValue := range named {
		entryKey.Mark()
		entryValue.Mark()
	}
	for first, second := range Sequence {
		first.Mark()
		second.Mark()
	}
}

type Items []Item

func ConvertedRanges(bytes []byte, items []Item) {
	for convertedOffset, convertedRune := range string(bytes) {
		var _ int = convertedOffset
		var _ rune = convertedRune
	}
	for _, convertedItem := range Items(items) {
		var _ Item = convertedItem
	}
	for convertedCount := range Count(len(items)) {
		var _ Count = convertedCount
	}
}
