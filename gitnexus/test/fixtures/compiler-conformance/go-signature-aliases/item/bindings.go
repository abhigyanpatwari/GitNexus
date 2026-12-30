package item

import (
	times "time"

	data "example.com/alias/ext"
)

type Numbers = []int
type Buffer = Numbers
type Vector []int
type Callback = func(x, y int) bool
type AliasMap = map[string]Buffer
type Times = []times.Time
type Bytes = []byte
type Mapper = func(x Numbers) AliasMap
type Count = int
type Queue = chan Count
type chanCount int
type Packet = struct {
	Count data.Payload `json:"batch Count"`
	Name  string       `json:"café"`
	Code  int
}
type Receive = func(<-chan Count) map[string] /* payload */ Packet
