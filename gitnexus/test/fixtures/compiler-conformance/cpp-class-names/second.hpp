#pragma once
namespace another {
struct Box {
  struct Config {
    operator const char *() const;
  };
};
} // namespace another
