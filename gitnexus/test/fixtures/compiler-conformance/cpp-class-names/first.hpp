#pragma once
namespace outer {
namespace geo {
struct Box {
  struct Config {
    operator bool() const;
  };
};
} // namespace geo
} // namespace outer
