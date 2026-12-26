package probe

type NumberValidator struct{}

func (n NumberValidator) Check(item int) bool { return true }
