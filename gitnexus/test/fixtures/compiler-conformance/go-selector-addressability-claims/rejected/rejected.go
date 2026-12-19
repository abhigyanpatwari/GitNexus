package rejected

import "example.com/selection/model"

type Name int

func (Name) Outer() {}

func localPointer() {
	var before Name
	before.Outer()
	type Name *model.Item
	var after Name
	after.Outer()
}

func localSlice() {
	type Name []model.Item
	var after Name
	after.Outer()
}

func mapField(m map[string]model.Row)      { m["k"].Field.Pointer() }
func nestedField(m map[string]model.Outer) { m["k"].Inner.Field.Pointer() }

type FieldBase struct{ Item model.Item }
type Factory struct{ FieldBase }

func (Factory) Item() model.Item { return model.Item{} }
func methodValue(f Factory)      { f.Item.Value() }

func promotedValue(m map[string]model.ByValue) { m["k"].Field.Pointer() }
func containedMap(c model.Container)           { c.Rows["k"].Field.Pointer() }

type CycleA struct{ *CycleB }
type CycleB struct{ *CycleA }

func missingInCycle(a CycleA) { a.Absent() }

func copiedMethod(f Factory) {
	fn := f.Item
	fn.Value()
}

func mapArrayElement(m map[string]model.Items) { m["k"].Array[0].Pointer() }

type NoItem struct{}

func missingShadowedField(model NoItem) int {
	item := model.Item
	return item.Pointer()
}

func shadowedAllocation(new func(int) int, Name int) { new(Name).Outer() }
func wrongMethodArgument(value int)                  { Name.Outer(value) }
