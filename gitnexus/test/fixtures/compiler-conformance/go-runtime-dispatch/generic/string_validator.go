package probe

type StringValidator struct{}

func (s StringValidator) Check(item string) bool { return true }
