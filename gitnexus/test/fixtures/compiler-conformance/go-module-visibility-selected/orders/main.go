package main

import "example.com/billing/repository"

func PlaceOrder(ledger *repository.Ledger) error {
  return ledger.Save()
}

type Order struct { ledger *repository.Ledger }

func PlaceOrderField(order *Order) error {
  return order.ledger.Save()
}

func PlaceOrderValue(ledger *repository.Ledger) error {
  save := ledger.Save
  return save()
}

func main() {}
