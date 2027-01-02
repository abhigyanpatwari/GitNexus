package command

type Command struct {
	children []*Command
	lines    []string
}

func New() *Command { return &Command{} }

func (c *Command) AddCommand(children ...*Command) {
	c.children = append(c.children, children...)
}

func (c *Command) Printf(format string, args ...any) {
	c.lines = append(c.lines, format)
}

func (c Command) Names(prefix string, first, second int, rest ...string) []string {
	return append(rest, prefix)
}
