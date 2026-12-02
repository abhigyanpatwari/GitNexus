package decorator

// The decorator shape from #2836: loggingRepo implements Repository and holds
// its delegate in a Repository-typed field. Interface dispatch fans out to
// every implementor, including the caller itself — kept as
// interface-dispatch-self so consumers can filter the over-approx self-loop
// without dropping a nested-decorator target.
type Repository interface {
	DeleteItem(id string) error
	Count() int
}

type SqlRepo struct{ dsn string }

func (s *SqlRepo) DeleteItem(id string) error { return nil }

func (s *SqlRepo) Count() int { return 0 }

type loggingRepo struct{ next Repository }

func (l *loggingRepo) DeleteItem(id string) error {
	l.next.Count()
	return l.next.DeleteItem(id)
}

func (l *loggingRepo) Count() int { return l.next.Count() }

// Service is the control: a caller that is not itself an implementation keeps
// the whole fan-out under plain interface-dispatch (no self-loop).
type Service struct{ repo Repository }

func (s *Service) Run(id string) error { return s.repo.DeleteItem(id) }

// Node is the control for genuine same-implementation dispatch: a tree walk
// recurses through an interface-typed parameter or local. Those self edges are
// also real over-approx targets and are kept as interface-dispatch-self —
// option 2 could not tell them apart from the decorator shape (#4150).
type Node interface {
	Walk(child Node) int
}

type leafNode struct{}

func (f *leafNode) Walk(child Node) int { return 1 }

type dirNode struct{}

func (d *dirNode) Walk(child Node) int { return child.Walk(nil) }

type linkNode struct{}

func (k *linkNode) Walk(child Node) int {
	var target Node = child
	return target.Walk(nil)
}
