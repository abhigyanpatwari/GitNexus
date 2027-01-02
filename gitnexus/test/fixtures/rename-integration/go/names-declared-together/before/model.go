package model

type Order struct {
	Price int
	Count int
}

func twice(n int) int { return n * 2 }

func total(order Order) int {
	price, count := order.Price, order.Count
	return twice(price * count)
}
