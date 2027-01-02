#pragma once

namespace reg {
inline void log(const char *text, int value) {}
} // namespace reg

inline void describePrimary() { reg::Traits<char>::name(); }
inline void describeSelected() { reg::Traits<int>::name(); }
inline void openAcquired() { reg::acquire().open(); }
inline void logNumber() { reg::log(1); }
inline void logText() { reg::log("value", 1); }
