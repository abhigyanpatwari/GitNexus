package main

import "example.com/quota/limits"

var start = limits.Quota + 1

func main() {
	if start > limits.Quota {
		println(limits.Left(start), limits.Shadow())
	}
}
