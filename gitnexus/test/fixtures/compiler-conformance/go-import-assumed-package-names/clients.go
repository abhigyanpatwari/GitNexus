package app

import (
	"example.com/go-sqlite"
	"example.com/nats.go"
)

func dependencyValues() (*nats.StreamConfig, *sqlite.Conn) {
	return &nats.StreamConfig{Name: "remote"}, &sqlite.Conn{Path: "remote"}
}
