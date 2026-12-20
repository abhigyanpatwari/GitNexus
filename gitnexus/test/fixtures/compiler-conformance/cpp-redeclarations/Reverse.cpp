#include "External.hpp"
#include "Defaults.hpp"

void reversed() { external(1, 2); }
void reverseByArgument() { api::Tag tag; match(tag); }
void reverseByName(api::Tag tag) { api::match(tag); }
