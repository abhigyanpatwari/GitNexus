package app

type StreamConfig struct{ Name string }

type Conn struct{ Path string }

func localValues() (*StreamConfig, *Conn) {
	return &StreamConfig{Name: "local"}, &Conn{Path: "local"}
}
