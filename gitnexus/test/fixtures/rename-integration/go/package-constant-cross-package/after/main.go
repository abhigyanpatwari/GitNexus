package main

import "example.com/quota/limits"

var start = limits.Ceiling + 1

func main() {
	if start > limits.Ceiling {
		println(limits.Left(start), limits.Shadow())
	}
}
