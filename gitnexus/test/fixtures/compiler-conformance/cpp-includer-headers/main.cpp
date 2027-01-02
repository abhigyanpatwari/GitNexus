#include "registry.hpp"

// The analyzer cannot expand this include, so the header looks absent.
#define FORMAT_HEADER "format.hpp"
#include FORMAT_HEADER

void writeValue() { format::write(1); }
void emitValue() { format::detail::emit<int>(1); }
