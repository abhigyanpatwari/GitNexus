package main

import "testing"

func TestDecode(t *testing.T) {
	if decodeAs[User](t, User{}).Name != "" {
		t.Fatal(decodeAs[string](t, "name"))
	}
	t.Run("sub", func(t *testing.T) { _ = decodeAs[*User](t, nil) })
}
