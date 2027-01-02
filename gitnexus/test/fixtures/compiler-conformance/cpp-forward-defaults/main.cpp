#include "containers.hpp"

using IntList = lib::List<int>;
using Json = lib::Json;
struct Wheel : lib::Ring<char> {};
struct Gear : lib::Ring<char, int> {};

void qualifiedStatic() { lib::List<int>::capacity(); }
void aliasStatic() { IntList::capacity(); }
void explicitArguments() { lib::List<int, long>::capacity(); }
void chainedResult() { IntList::make().size(); }
void deducedResult() {
  auto list = lib::List<int>::make();
  list.push(1);
}
void parameter(IntList &list) { list.push(1); }
void twoDefaults() { lib::Map<int, char>::of(1, 'c'); }
void twoDefaultsResult() {
  auto map = lib::Map<int, char>::of(1, 'c');
  map.put(1, 'c');
}
void selectedRing(lib::Ring<char> &ring) { ring.spin(); }
void selectedBase(Wheel &wheel) { wheel.spin(); }
void primaryBase(Gear &gear) { gear.spin(); }
void primary() { lib::Serializer<int>::write(1); }
void specialized() { lib::Serializer<char>::write('c'); }
void importedAlias() { Json::parse("x"); }
void namespaceAlias() { lib::Json::parse("x"); }
void emptyArguments() { lib::Document<>::parse("x"); }
void templateParameter() { lib::Tree<>::parse("x"); }
void aliasParameter(const Json &json) { json.dump(); }
void aliasResult() {
  auto json = Json::parse("x");
  json.dump();
}
void specializedDefault() { lib::Buffer<int>::reset(); }
void specializedAlias(lib::IntBuffer &buffer) { buffer.fill(); }
void specializedSpelling() { lib::Buffer<int, lib::Allocator<int>>::reset(); }
void otherDefault() { lib::Buffer<char>::reset(); }
void otherArgument() { lib::Buffer<int, lib::Allocator<char>>::reset(); }

void usingNamespace() {
  using namespace lib;
  List<int>::capacity();
}
