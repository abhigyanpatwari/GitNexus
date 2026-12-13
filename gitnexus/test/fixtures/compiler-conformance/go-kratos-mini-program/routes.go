package catalog
import transport "github.com/go-kratos/kratos/v2/transport/http"
import api "github.com/go-kratos/kratos/v2/handlers"
type Catalog interface { List() }
func register(s *transport.Server, service Catalog) {
  r := s.Route("/v1")
  r.POST("/items", makeList(service))
  r.GET("/items", makeList(service))
  r.POST("/qualified", api.NewItems(service))
}
func makeList(service Catalog) func() {
  return func() { service.List() }
}
