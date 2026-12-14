module example.com/app

go 1.22

require (
	example.com/go-sqlite v0.0.0
	example.com/nats.go v0.0.0
)

replace example.com/go-sqlite => ../../../../tools/compiler-conformance/go/testdata/go-sqlite

replace example.com/nats.go => ../../../../tools/compiler-conformance/go/testdata/nats-go
