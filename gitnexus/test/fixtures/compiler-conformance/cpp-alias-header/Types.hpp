struct Impl {
    static int id();
    int read() const;
};

namespace api {
struct Impl {
    static int id();
    int read() const;
};
typedef Impl Handle;
using Alias = Handle;
}
using Global = api::Impl;
