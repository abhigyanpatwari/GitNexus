package catalog
import transport "github.com/go-kratos/kratos/v2/transport/http"
type Catalog interface { List() }
func register(s *transport.Server, service Catalog) {
  r := s.Route("/v1")
  r.POST("/items", makeList(service))
  r.GET("/items", makeList(service))
}
func makeList(service Catalog) func() {
  return func() { service.List() }
}
