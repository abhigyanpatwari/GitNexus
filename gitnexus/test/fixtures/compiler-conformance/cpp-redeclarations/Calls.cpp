#include "Defaults.hpp"
#include "External.hpp"

void value(const int x) {}
void pointer(int* const p) {}
void pointer(const int* p) {}
void pick(int x, int y) {}
void pick(double x) {}

namespace api {
void route(const Tag tag) {}
}

template<class T> void work(T);
template<class U> void work(U x) {}

void callValue() { value(1); }
void mutablePointer(int* p) { pointer(p); }
void constPointer(const int* p) { pointer(p); }
void fromHeader() { pick(1); }
void explicitSecond() { pick(1, 2); }
void byArgument(api::Tag tag) { route(tag); }
void byName(api::Tag tag) { api::route(tag); }
void renamed() { work(1); }
void useDefault() { external(1); }
void supplyBoth() { external(1, 2); }
void matchByArgument(api::Tag tag) { match(tag); }
void matchByName(api::Tag tag) { api::match(tag); }
