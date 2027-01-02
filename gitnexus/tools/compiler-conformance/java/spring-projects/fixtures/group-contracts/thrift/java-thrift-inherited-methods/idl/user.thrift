include "base.thrift"

namespace java demo.user

service UserService extends base.BaseService {
  string getUser(1: i64 id)
}
