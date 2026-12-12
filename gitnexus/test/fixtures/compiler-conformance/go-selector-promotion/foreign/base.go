package foreign

type A struct{}

func (A) Who() string { return "A" }

type B struct{}

func (B) Who() string { return "B" }

type Base struct {
	Entry   A
	private B
}

func (Base) Echo() string { return "Base.Echo" }

type Generic[T any] struct{ Entry A }

func (Generic[T]) Echo() string { return "Generic.Echo" }
