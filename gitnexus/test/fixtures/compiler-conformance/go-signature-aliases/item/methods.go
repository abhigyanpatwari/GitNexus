package item

import "time"

type Service interface {
	Consume(Buffer)
}
type Consumer struct{}

func (Consumer) Consume([]int) {}

type Wrong struct{}

func (Wrong) Consume(Vector) {}

type Other struct{}

func (Other) Consume([]string) {}

type Handler interface{ Handle(Callback) }
type Worker struct{}

func (Worker) Handle(func(int, int) bool) {}

type MapStore interface{ Get() AliasMap }
type Store struct{}

func (Store) Get() map[string][]int { return nil }

type Timer interface{ Times(Times) }
type Clock struct{}

func (Clock) Times([]time.Time) {}

type ByteStore interface{ Put(Bytes) }
type Raw struct{}

func (Raw) Put([]uint8) {}

type Callable interface{ Apply(Mapper) }
type Runner struct{}

func (Runner) Apply(func([]int) map[string][]int) {}

type Stream interface{ Send(Queue) }
type Pipe struct{}
type Named struct{}

func (Pipe) Send(chan int)   {}
func (Named) Send(chanCount) {}

type Channel interface{ Read(Receive) }
type Receiver struct{}
type DifferentTag struct{}

func (Receiver) Read(func(<-chan int) map[string]struct {
	Count []uint8 "json:\"batch Count\""
	Name  string  "json:\"caf\u00e9\""
	Code  int     ""
}) {
}
func (DifferentTag) Read(func(<-chan int) map[string]struct {
	Count []uint8 `json:"batchCount"`
	Name  string  `json:"café"`
	Code  int
}) {
}

var _ Stream = Pipe{}
var _ Channel = Receiver{}
var _ Service = Consumer{}
var _ Handler = Worker{}
var _ MapStore = Store{}
var _ Timer = Clock{}
var _ ByteStore = Raw{}
var _ Callable = Runner{}
