#include "first.hpp"
#include "second.hpp"

namespace core {
struct Token {
  operator bool() const;
};
} // namespace core
namespace api = core;
namespace published {
using core::Token;
} // namespace published
struct Base {
  struct Option {
    operator bool() const;
  };
};
struct Derived : Base {};

void log(bool value);
void log(const char *value);
void write(api::Token token);
void write(...);

// One class can have several names.
void complete(core::Token token) { log(token); }
void throughAlias(api::Token token) { log(token); }
void throughUsing(published::Token token) { log(token); }
void throughBase(Derived::Option option) { log(option); }
void aliasParameter(core::Token token) { write(token); }
void usingArgument(published::Token token) { write(token); }

// Two classes can have one name.
void firstBox(outer::geo::Box::Config config) { log(config); }
void secondBox(another::Box::Config config) { log(config); }
namespace outer {
void relative(geo::Box::Config config) { log(config); }
} // namespace outer
