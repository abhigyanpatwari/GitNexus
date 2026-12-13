package addresses

func inaccessiblePointer(m map[string]V) { m["k"].Pointer() }
func spacedMap(m map [string]V) { m["k"].Pointer() }
func fromUnaddressable() { makeMap()["k"].Pointer() }
func fromMethod(s Source) { s.Values()["k"].Pointer() }
func onTemporary() { valueResult().Pointer() }
func commented(m map /* key */ [string]V) { m["k"].Pointer() }
