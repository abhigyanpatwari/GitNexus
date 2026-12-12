package item

import times "time"

type Numbers = []int
type Buffer = Numbers
type Vector []int
type Callback = func(x, y int) bool
type AliasMap = map[string]Buffer
type Times = []times.Time
type Bytes = []byte
type Mapper = func(x Numbers) AliasMap
