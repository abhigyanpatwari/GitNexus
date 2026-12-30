namespace api {
struct Impl {
    static int id();
    int read() const;
};
using Source = Impl;
}

#include "Parent.hpp"
