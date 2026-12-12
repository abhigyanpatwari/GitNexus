package probe

type Validator[T any] interface {
	Check(item T) bool
}

var _ Validator[string] = (*StringValidator)(nil)
