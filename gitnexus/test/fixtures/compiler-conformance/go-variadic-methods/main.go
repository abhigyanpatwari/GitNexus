package main

import "example.com/govariadicmethods/command"

type printer interface {
	Printf(format string, args ...any)
}

// listPrinter takes a slice, so it is not a printer.
type listPrinter struct{}

func (listPrinter) Printf(format string, args []any) {}

// prefixed declares a shorter Printf than the one that it embeds.
type prefixed struct{ *command.Command }

func (p prefixed) Printf(format string) {}

type embedded struct{ *command.Command }

func noValues(c *command.Command) {
	c.AddCommand()
	c.Printf("done")
}

func oneValue(c *command.Command) {
	c.AddCommand(command.New())
	c.Printf("%d", 1)
}

func manyValues(c *command.Command, name string, err error) {
	first, second := command.New(), command.New()
	c.AddCommand(first, second)
	c.AddCommand(first, second, command.New())
	c.Printf("%s: %v", name, err)
	c.Printf("%s %s %d", name, name, len(name))
	c.Names("a", 1, 2, "b", "c", "d")
}

func spread(c *command.Command, children []*command.Command, args []any) {
	c.AddCommand(children...)
	c.Printf("%v %v", args...)
}

func throughInterface(p printer) {
	p.Printf("%d %d %d", 1, 2, 3)
}

func throughEmbedding(e embedded, p prefixed) {
	e.Printf("%d %d", 1, 2)
	p.Printf("own")
}

func methodValue(c *command.Command) {
	print := c.Printf
	print("%d %d", 1, 2)
}

func main() {
	root := command.New()
	noValues(root)
	oneValue(root)
	manyValues(root, "root", nil)
	spread(root, nil, nil)
	throughInterface(root)
	throughEmbedding(embedded{root}, prefixed{root})
	methodValue(root)
	var list listPrinter
	list.Printf("list", nil)
}
