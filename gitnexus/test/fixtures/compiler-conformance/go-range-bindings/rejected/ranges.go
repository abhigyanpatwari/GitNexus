package rejected

type Item struct{}
type Channel chan Item

func (Channel) Close() {}
func (Item) Save()     {}

func WrongReceiver(ch Channel) {
	for value := range ch {
		value.Save()
		value.Close()
	}
}

func SendOnly(ch chan<- Item) {
	for unreachable := range ch {
		unreachable.Save()
	}
}

func NonInteger(n float32) {
	for range n {
	}
}

func BadYield(sequence func(func(Item) int)) {
	for range sequence {
	}
}

func IndexIsInt(items []Item) {
	for index := range items {
		index.Save()
	}
}

func (Item) Mark() {}

func LocalElementOwner() {
	type Item int
	var ch chan Item
	for value := range ch {
		value.Mark()
	}
}
