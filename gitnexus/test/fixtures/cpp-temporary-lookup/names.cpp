#include "factory.hpp"
namespace unrelated { struct Imported {}; }
void take(...);
int Widget();
namespace inner {
  struct Widget {};
  void nearClass() { take(Widget()); }
}
struct Callable {};
void shadow() {
  take(Callable());
  { auto Callable = [] { return 1; }; take(Callable()); }
  take(Callable());
}
void fromHeader() { take(Imported()); }
struct Later {};
void before() { take(Later()); }
int Later();
void after() { take(Later()); }
