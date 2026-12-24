package lib

type Target struct{}

func (Target) Who() {}

type Foreign struct{ secret Target }

func (Foreign) private() {}

func Source() Target { return Target{} }
