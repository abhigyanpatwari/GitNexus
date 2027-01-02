package server

import "net/http"

const Addr = ":80"

func New() *http.Server { return &http.Server{Addr: Addr} }
