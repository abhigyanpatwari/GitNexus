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
template<int> using Fixed = Alias;
using Chosen = Fixed<1>;
using Pointer = const Chosen*;
typedef Chosen& Reference;
}
using Global = api::Impl;
