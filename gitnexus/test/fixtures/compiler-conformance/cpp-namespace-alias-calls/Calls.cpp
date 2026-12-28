#include "Lib.hpp"

namespace client { namespace api { void process(); } }
namespace client {
void local() { api::process(); }
void global() { ::api::process(); }
}
void direct() { api::process(); }
namespace root = library;
namespace chain = root;
void nested() { chain::detail::process(); }
namespace public_api { inline namespace v1 { namespace short_name = ::api; } }
void through_inline() { public_api::short_name::process(); }

void before_include() { api::pick(1.0); }
void other_unit() { api::pick('x'); }
#include "More.hpp"
void after_include() { api::pick(1.0); }
void before_declaration() { api::pick(1); }
namespace library::detail { void pick(long); }
void after_declaration() { api::pick(1L); }

namespace target { void work(); }
namespace { namespace N { namespace A = ::target; } }
namespace N {
namespace A { void work(); }
void separate() { A::work(); }
}
namespace alias = target;
void original() { alias::work(); }
namespace real { void run(); }
namespace hidden = real;
namespace {
struct hidden { static void run() {} };
void class_hides_alias() { hidden::run(); }
}

namespace names {
inline namespace v1 {
namespace short_name = ::target;
namespace detail { void trace(); }
}
}
namespace from_inline = names::short_name;
namespace child = names::detail;
void inline_alias() { from_inline::work(); }
void inline_child() { child::trace(); }

namespace imported { using target::work; }
namespace nominated { using namespace target; }
namespace internal { namespace { void trace() {} } }
namespace first = imported;
namespace second = nominated;
namespace third = internal;
void named_using() { first::work(); }
void directive() { second::work(); }
void unnamed_child() { third::trace(); }

namespace target {
void convert(int);
template<class T> void convert(T);
}
void explicit_argument() { alias::convert<int>(2); }
void nested_argument() { names::short_name::convert<int>(2); }

namespace source { namespace impl { void work(); } }
namespace bridge { using namespace source; }
namespace local {
using namespace source;
namespace short_name = impl;
void by_directive() { short_name::work(); }
}
namespace via_bridge = bridge::impl;
void by_qualified_directive() { via_bridge::work(); }
namespace wrapper {
namespace {
namespace impl { void trace() {} }
namespace shortcut = ::target;
}
}
namespace inner = wrapper::impl;
namespace indirect = wrapper::shortcut;
void by_unnamed_namespace() { inner::trace(); }
void by_unnamed_alias() { indirect::work(); }

namespace sibling {
using namespace source;
namespace impl { void work(); }
namespace local_name = impl;
void sibling_call() { local_name::work(); }
}
void by_block_directive() {
  using namespace source;
  namespace local_name = impl;
  local_name::work();
}
