package pkg

var Handlers map[string]func()

type Thing struct{}

func (t *Thing) Do() int { return 1 }

func New() *Thing { return &Thing{} }

func Make[T any]() *Thing { return &Thing{} }

type Gadget struct{}

func (g *Gadget) Spin() {}

type Widget struct{}

func (w *Widget) Spin() {}

func Create() *Gadget { return &Gadget{} }

type WidgetFactory struct{}

func (f *WidgetFactory) Create() *Widget { return &Widget{} }
