#include "Types.hpp"
int early() { return api::Alias::id(); }
int pointer(api::Alias* value) { return value->read(); }
int reference(api::Alias& value) { return value.read(); }
int constant(const Global& value) { return value.read(); }

constexpr auto expectedId = &api::Impl::id;
static_assert(&api::Alias::id == expectedId);
static_assert(&Global::read == &api::Impl::read);
static_assert(&api::Alias::id != &Impl::id);

int later() { return api::Alias::id(); }
int chained() { return api::Chosen::id(); }
int arrow(api::Pointer value) { return value->read(); }
int dot(api::Reference value) { return value.read(); }
int localQualified(api::Impl& value) {
    api::Alias& local = value;
    return local.read();
}
