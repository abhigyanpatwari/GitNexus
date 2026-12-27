struct Local { static int id(); };
namespace supplied { struct Source { static constexpr int id() { return 14; } }; }
#include "Types.hpp"
#include "Middle.hpp"

int throughHeader() { return Parent::id(); }
int throughIncluder() { return Provided::id(); }
int throughSibling() { return Selected::id(); }
int throughReceiver(Frozen& v) { return v.read(); }

constexpr auto expectedId = &api::Impl::id;
static_assert(&Parent::id == expectedId);
constexpr auto expectedLocal = &Local::id;
static_assert(&Provided::id == expectedLocal);
static_assert(&Selected::id == expectedId);
static_assert(&Frozen::read == &api::Impl::read);

using FromIncluder = forwarded::Source;
constexpr int throughNamespaceHeader() { return FromIncluder::id(); }
static_assert(throughNamespaceHeader() == 14);

// The two aliases have different origins but the same include site here.
using FromChain = redirected::Source;
constexpr int throughForwarded() { return FromChain::id(); }
static_assert(throughForwarded() == 14);

using FromWrapped = wrapper::forwarded::Source;
constexpr int throughWrapper() { return FromWrapped::id(); }
static_assert(throughWrapper() == 14);
