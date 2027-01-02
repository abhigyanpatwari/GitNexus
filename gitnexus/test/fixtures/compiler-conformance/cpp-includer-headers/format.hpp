#pragma once

namespace format {
void write(int value);
namespace detail {
template <class T> void emit(T value);
}
} // namespace format
