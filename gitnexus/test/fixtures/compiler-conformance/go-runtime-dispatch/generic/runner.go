package probe

func Run(v Validator[string]) bool { return v.Check("x") }
