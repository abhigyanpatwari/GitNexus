// [class.access.base] The class named by the qualifier matters for static members.
namespace Grants {
struct B { protected: static void read() {} };
struct D : B { friend struct F; friend void lookup(D&); };
struct F {
  void viaDerived(D& d) { d.D::read(); }
  struct Nested { void nested(D& d) { d.D::read(); } };
};
void lookup(D& d) { d.D::read(); }
struct Peer;
struct Grantor : D { friend struct Peer; };
struct Peer { void throughGrant(Grantor& s) { s.Grantor::read(); } };
struct Hidden : private B { friend struct Private; };
struct Private { void hidden(Hidden& b) { b.Hidden::read(); } };
struct StaticCaller : B { void fromCaller(B& b) { b.B::read(); } };
}
namespace Instance {
struct B { protected: void read() {} };
struct D : B { friend struct F; };
struct F { void instance(D& d) { d.B::read(); } };
}
