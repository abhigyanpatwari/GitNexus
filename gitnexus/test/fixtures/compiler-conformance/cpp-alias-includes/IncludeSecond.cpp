// The same alias in Caller.cpp reaches that file's declaration of Local.
struct Local { static int id(); };
namespace supplied {}
#include "Types.hpp"
#include "Aliases.hpp"

int readFromSecond() { return Provided::id(); }
int typedFromSecond(Provided& x) { return x.id(); }
constexpr auto expectedLocal = &Local::id;
static_assert(&Provided::id == expectedLocal);
