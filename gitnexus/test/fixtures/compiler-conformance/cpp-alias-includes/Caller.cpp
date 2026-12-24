#include "Types.hpp"
#include "Aliases.hpp"

int throughHeader() { return Parent::id(); }
int throughSibling() { return Selected::id(); }
int throughReceiver(Frozen& v) { return v.read(); }

constexpr auto expectedId = &api::Impl::id;
static_assert(&Parent::id == expectedId);
static_assert(&Selected::id == expectedId);
static_assert(&Frozen::read == &api::Impl::read);
