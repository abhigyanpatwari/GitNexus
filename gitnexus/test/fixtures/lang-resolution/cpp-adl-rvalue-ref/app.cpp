#include "audit.h"
#include "record-rvalue.h"

namespace app {
  void runRvalueRef() {
    audit::Event e;
    record(static_cast<audit::Event&&>(e));
  }
}
