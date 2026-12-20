// Minimal local API for type-checking generated route registrations offline.
package http

type Server struct{}
type Router struct{}

func (*Server) Route(prefix string) *Router { return nil }
func (*Router) POST(path string, handler func()) {}
func (*Router) GET(path string, handler func()) {}
