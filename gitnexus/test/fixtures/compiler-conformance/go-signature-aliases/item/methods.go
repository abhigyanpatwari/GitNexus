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

var _ Service = Consumer{}
var _ Handler = Worker{}
var _ MapStore = Store{}
var _ Timer = Clock{}
var _ ByteStore = Raw{}
var _ Callable = Runner{}
