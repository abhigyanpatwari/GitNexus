package main

import "example.com/selection/model"

type Number int

func (Number) Own() int { return 3 }

type (
	Alias     = Number
	Qualified = model.Item
)

var _ Number = Alias(0)
var _ *Qualified = (*model.Item)(nil)

func mapValue(m map[string]model.Row) int           { return m["k"].Field.Value() }
func mapPointerField(m map[string]model.Row) int    { return m["k"].Ptr.Pointer() }
func mapPointerElement(m map[string]*model.Row) int { return m["k"].Field.Pointer() }
func mapPointerHop(m map[string]model.Outer) int    { return m["k"].Link.Field.Pointer() }
func sliceField(s []model.Row) int                  { return s[0].Field.Pointer() }

func localScope() int {
	var outer Number
	v := outer.Own()
	goto local
local:
	type (
		Number     *model.Item
		LocalAlias = model.Item
		Qualified  model.Item
		Local      Qualified
	)
	var _ Number
	var _ *LocalAlias = (*model.Item)(nil)
	return v
}

func main() {
	if methodExpression(3) != 3 || freshPointer() != 7 {
		panic("wrong explicit or allocated receiver")
	}
	row := model.Row{Ptr: &model.Item{}}
	rows := map[string]model.Row{"k": row}
	if mapValue(rows) != 1 || mapPointerField(rows) != 2 {
		panic("wrong value or pointer field")
	}
	if mapPointerElement(map[string]*model.Row{"k": &row}) != 2 || mapPointerHop(map[string]model.Outer{"k": {Link: &row}}) != 2 {
		panic("wrong pointer-mediated field")
	}
	if promotedPointer(map[string]model.ByPointer{"k": {Row: &row}}) != 2 || sliceField([]model.Row{row}) != 2 || arrayField([1]model.Row{row}) != 2 || localScope() != 3 {
		panic("wrong promoted, indexed or local receiver")
	}
	if model.RangePointer([]map[string]*model.Item{{"k": row.Ptr}}) != 2 {
		panic("wrong ranged map element")
	}
	if mapSliceElement(map[string]model.Items{"k": {Slice: []model.Item{{}}}}) != 2 {
		panic("wrong slice element on map-held struct")
	}
	h := ImportedField{Row: row}
	if h.OnPointer() != 2 || onQualified(row) != 2 || shadowedImport(NamedField{}) != 7 || preservedAnnotation() != 2 {
		panic("wrong qualified field")
	}
}

func promotedPointer(m map[string]model.ByPointer) int { return m["k"].Field.Pointer() }
func arrayField(a [1]model.Row) int                    { return a[0].Field.Pointer() }

type ImportedField struct{ Row model.Row }

func (h *ImportedField) OnPointer() int { return h.Row.Field.Pointer() }
func onQualified(row model.Row) int     { return row.Field.Pointer() }

func mapSliceElement(m map[string]model.Items) int { return m["k"].Slice[0].Pointer() }

type LocalItem struct{}

func (*LocalItem) Pointer() int { return 7 }

type NamedField struct{ Item LocalItem }

func shadowedImport(model NamedField) int {
	item := model.Item
	return item.Pointer()
}

func annotated(model model.Item) model.Item { return model }

func preservedAnnotation() int {
	item := annotated(model.Item{})
	return item.Pointer()
}

func methodExpression(value Number) int { return Number.Own(value) }
func freshPointer() int                 { return new(LocalItem).Pointer() }
