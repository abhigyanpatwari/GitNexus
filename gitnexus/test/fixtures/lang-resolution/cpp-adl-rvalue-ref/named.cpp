#include "audit.h"
#include "record-rvalue.h"

// Compiler-negative: a named rvalue reference is an lvalue, and g++ rejects the
// call, "cannot bind rvalue reference of type 'audit::Event&&' to lvalue of type
// 'audit::Event'", so no CALLS edge may be recorded.
namespace app {
  void runNamedRvalueRef() {
    audit::Event e;
    audit::Event&& rr = static_cast<audit::Event&&>(e);
    record(rr);
  }
}
