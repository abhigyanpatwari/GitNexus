package main

import "example.com/factory/pkg"

func fresh() {
	pkg.New().Do()
	pkg.Make[int]().Do()
}

func shadowedByMethod() {
	pkg.Create().Spin()
}

func main() {}
