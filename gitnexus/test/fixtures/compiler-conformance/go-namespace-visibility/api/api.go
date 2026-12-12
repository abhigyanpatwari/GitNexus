package api

func target() int { return 1 }

func Target() int { return 2 }

type thing struct{}

type Thing struct{}

var hidden = 1

var Shown = 2

func helper() *Thing { return &Thing{} }

func Maker() *Thing { return &Thing{} }

func (t *Thing) Pub() {}

func SameFile() int { return target() }
