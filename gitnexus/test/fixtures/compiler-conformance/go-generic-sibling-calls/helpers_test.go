package main

import "testing"

func decodeAs[T any](t *testing.T, v any) T {
	t.Helper()
	return Convert[T](v)
}
