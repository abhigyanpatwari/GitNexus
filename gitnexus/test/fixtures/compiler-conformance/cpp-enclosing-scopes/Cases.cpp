// [namespace.alias] Lookup in a using-declaration follows the alias visible there.
namespace Impl { template<class T> struct Base { void read() {} }; }
namespace Other { template<class T> struct Base { void read() {} }; }
namespace X = Impl;
using X::Base;
template<class T> struct Direct : Base<T> {};
template<class T> struct Imported : Base<T> { using Base<T>::read; };
void inherited(Direct<int>& d) { d.read(); }
void qualified(Direct<int>& d) { d.Base<int>::read(); }
void imported(Imported<int>& d) { d.read(); }
namespace Nested {
namespace B = Other;
namespace C = B;
using C::Base;
template<class T> struct Chain : Base<T> {};
void chain(Chain<int>& d) { d.read(); }
void chainedQualifier(Chain<int>& d) { d.Base<int>::read(); }
}
namespace Shadow {
namespace X = Other;
using X::Base;
template<class T> struct Near : Base<T> {};
void closer(Near<int>& d) { d.read(); }
}
namespace Root {
namespace X = Other;
using ::X::Base;
template<class T> struct Absolute : Base<T> {};
void absolute(Absolute<int>& d) { d.read(); }
}
namespace Alias { namespace Selected = Other; }
namespace Reopen { namespace Chosen = Alias::Selected; }
namespace Reopen {
using Chosen::Base;
template<class T> struct Reopened : Base<T> {};
void through(Reopened<int>& d) { d.read(); }
}
namespace Qualified {
using Alias::Selected::Base;
template<class T> struct Outer : Base<T> {};
void multiple(Outer<int>& d) { d.read(); }
}
namespace Library { namespace Detail { template<class T> struct Node { void read() {} }; } }
namespace Redirect = Library;
using Redirect::Detail::Node;
template<class T> struct Deep : Node<T> {};
void suffix(Deep<int>& d) { d.read(); }
namespace AliasTemplate {
namespace Via = Impl;
using Via::Base;
template<class T> using Handle = Base<T>;
void aliasReceiver(Handle<int>& d) { d.read(); }
}

namespace Late {
// The using-declaration precedes the inner alias, even when the base does not.
using X::Base;
namespace X = Other;
template<class T> struct Later : Base<T> {};
void beforeShadow(Later<int>& d) { d.read(); }
using IntLater = Later<int>;
void aliasObject(IntLater& d) { d.read(); }
}
namespace Local {
namespace Here = Impl;
void unrelated() { namespace Here = Other; }
using Here::Base;
template<class T> struct Chosen : Base<T> {};
void outside(Chosen<int>& d) { d.read(); }
}

// A class nested in a union has a different identity from its namesakes.
namespace Tester {
class Inner { void read() {} };
union U {
  class Inner { friend class F; void read() {} };
};
union V {
  class Inner { friend class G; void read() {} };
};
class F {
  void inside(U::Inner& i) { i.read(); }
};
class G {
  void sibling(V::Inner& i) { i.read(); }
};
}
namespace NestedFriend {
struct Host {
  class Item { void read() {} };
  union Store {
    struct Item { private: friend class Access; void read() {} };
  };
};
class Access {
  void nested(Host::Store::Item& item) { item.read(); }
};
}
// [dcl.type.elab] Unqualified lookup stops at the nearest namespace.
class Global;
namespace N {
class Host { friend class Global; void read() {} };
class Global {
  void allowed(Host& h) { h.read(); }
};
class Qualified { friend class ::Global; void read() {} };
}
class Global {
  void named(N::Qualified& q) { q.read(); }
};
