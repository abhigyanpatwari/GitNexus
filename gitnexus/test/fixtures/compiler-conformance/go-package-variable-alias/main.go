package main

import p "example.com/qualified/model"

func short() string {
	addr := p.Address
	return addr.Who()
}

func variable() string {
	var addr = p.Address
	return addr.Who()
}

func main() {
	if short() != "Place" || variable() != "Place" {
		panic("wrong address")
	}
}
