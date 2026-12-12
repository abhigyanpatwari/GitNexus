package model

type Item struct{}

func (Item) Value() int    { return 1 }
func (*Item) Pointer() int { return 2 }

type Row struct {
	Field Item
	Ptr   *Item
}

type Outer struct {
	Inner Row
	Link  *Row
}

type ByValue struct{ Row }
type ByPointer struct{ *Row }
type Container struct{ Rows map[string]Row }

func RangePointer(rows []map[string]*Item) int {
	for _, row := range rows {
		return row["k"].Pointer()
	}
	return 0
}

type Items struct {
	Slice []Item
	Array [1]Item
}
