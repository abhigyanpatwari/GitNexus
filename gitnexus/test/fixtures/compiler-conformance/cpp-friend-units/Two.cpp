#include "Grant.hpp"

struct Client {
  static int enter(Vault v) { return v.read(); }
};
