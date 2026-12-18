package lib

func internalField(v Foreign)  { v.secret.Who() }
func internalMethod(v Foreign) { v.private() }
