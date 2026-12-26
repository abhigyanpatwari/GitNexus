struct Default { static constexpr int id() { return 1; } };
struct Local { static constexpr int id() { return 2; } };
using Choice = Default;

namespace api::detail {
using Choice = Local;
typedef Local Choice;
}
namespace service = api::detail;

struct Parent { using Choice = Local; };
struct Child : Parent {
    static constexpr int inherited() { return Choice::id(); }
};
struct Later {
    static constexpr int body() { return Choice::id(); }
    using Choice = Local;
};

struct Future;
using Forward = Future;
struct Future { static constexpr int id() { return 3; } };
using Enclosing = Parent;
using Projected = Enclosing::Choice;
using ViaNamespace = service::Choice;
template<class> using Fixed = Local;

constexpr int first() { return api::detail::Choice::id(); }
constexpr int second() { return service::Choice::id(); }
constexpr int third() { return ViaNamespace::id(); }
constexpr int inheritedQualified() { return Child::Choice::id(); }
constexpr int projected() { return Projected::id(); }
constexpr int fixed() { return Fixed<int>::id(); }
constexpr int complete() { return Forward::id(); }

static_assert(Child::inherited() == 2);
static_assert(Later::body() == 2);
static_assert(first() == 2);
static_assert(second() == 2);
static_assert(third() == 2);
static_assert(inheritedQualified() == 2);
static_assert(projected() == 2);
static_assert(fixed() == 2);
static_assert(complete() == 3);

// A qualifier after . or -> is looked up in the object's class first.
// Mirrors Clang CXX/basic/basic.lookup/basic.lookup.classref/p4-cxx11.cpp.
struct Source { constexpr int id() const { return 4; } };
struct Record : Source {
    typedef Source Key;
    constexpr int id() const { return 5; }
};
struct Reader {
    using Key = Default;
    constexpr int load(const Record* value) const { return value->Key::id(); }
};
using Key = int;
using Entry = Record;
constexpr int byValue(const Entry& value) { return value.Key::id(); }
constexpr int byPath(const Record* value) { return value->Record::Key::id(); }
constexpr int unqualified(const Entry& value) { return value.id(); }

constexpr Record example{};
static_assert(Reader{}.load(&example) == 4);
static_assert(byValue(example) == 4);
static_assert(byPath(&example) == 4);
static_assert(unqualified(example) == 5);

// Repeated aliases keep the original type, including a fixed-target
// template (Clang SemaCXX/alias-template.cpp, RedeclAliasTypedef).
template<class T> using View = Record;
template<class U> using View = View<U>;
constexpr int fromView(const View<int>& value) { return value.Key::id(); }
constexpr int byClass(const Entry& value) { return value.Source::id(); }
static_assert(fromView(example) == 4);
static_assert(byClass(example) == 4);

struct Root {
    using Base = Root;
    constexpr int id() const { return 6; }
    static constexpr int tag() { return 7; }
};
struct First : Root {};
struct Second : Root {};
struct Repeated : First, Second {};
struct SharedFirst : virtual Root {};
struct SharedSecond : virtual Root {};
struct Shared : SharedFirst, SharedSecond {};
int sharedInstance(const Shared& value) { return value.Base::id(); }
constexpr int staticAcrossCopies(const Repeated& value) { return value.Base::tag(); }
static_assert(staticAcrossCopies(Repeated{}) == 7);

struct PrivateOwner : private Root {
    int fromPrivate(const PrivateOwner& d) { return d.Root::id(); }
};
using Origin = Root;
struct ProtectedOwner : protected Root {
    int fromProtected(const ProtectedOwner& d) { return d.Origin::id(); }
};
namespace protected_access {
struct Child : ProtectedOwner {
    int throughProtected(const Child& d) { return d.Origin::id(); }
};
}

struct Restricted {
protected:
    static constexpr int tag() { return 8; }
};
struct LeftPath : Restricted {};
struct RightPath : Restricted {};
struct Join : LeftPath, RightPath {
    constexpr int fromStatic(const Join& d) const { return d.Restricted::tag(); }
};
static_assert(Join{}.fromStatic(Join{}) == 8);

struct ImportStatic : First, Second { using Root::tag; };
struct ImportShared : SharedFirst, SharedSecond { using Root::id; };
struct Expose : private Root { using Root::id; };
using PublicHandle = Expose;
int importedStatic(const ImportStatic& d) { return d.tag(); }
int importedShared(const ImportShared& d) { return d.id(); }
int reexposed(const PublicHandle& d) { return d.id(); }

struct OutOfLine : private Root {
    int select(const OutOfLine& d);
};
int OutOfLine::select(const OutOfLine& d) { return d.Origin::id(); }

constexpr int viaInjectedBase(const Repeated& d) { return d.Root::tag(); }
constexpr int viaRepeatedType(const Repeated& d) { return d.Repeated::tag(); }
constexpr int chosenPath(const Repeated& d) { return d.First::id(); }
constexpr int viaExternalAlias(const PrivateOwner& d) { return d.Origin::tag(); }
constexpr int viaPublicUsing(const PublicHandle& d) { return d.PublicHandle::id(); }
static_assert(viaInjectedBase({}) == 7 && viaRepeatedType({}) == 7 && chosenPath({}) == 6);
static_assert(viaExternalAlias({}) == 7 && viaPublicUsing({}) == 6);

struct Access : private Restricted { public: using Restricted::tag; };
constexpr int viaExposedStatic(const Access& d) { return d.Access::tag(); }
static_assert(viaExposedStatic({}) == 8);

class Vault : public Root {
    using Key = Root;
    typedef Root Legacy;
    static constexpr int tag() { return 10; }
protected:
    using Token = Root;
public:
    using Exposed = Key;
    constexpr int inside() const { return Key::tag() + Legacy::id(); }
    static constexpr int own() { using Self = Vault; return Self::tag(); }
    friend struct Inspector;
};
struct VaultAccess : Vault {
    constexpr int inherited() const { return Token::id(); }
};
using Published = Vault::Exposed;
constexpr int exported() { return Published::tag(); }
static_assert(Vault{}.inside() == 13 && Vault::own() == 10);
static_assert(VaultAccess{}.inherited() == 6 && exported() == 7);

struct Unlock : private Vault { using Vault::Token; };
struct PublicView : Unlock {};
using Released = PublicView::Token;
constexpr int released() { return Released::tag(); }
struct Inspector {
    static constexpr int inspectKey() { using Key = Vault::Key; return Key::tag(); }
    static constexpr int inspectTag() { using Name = Vault; return Name::tag(); }
};
static_assert(released() == 7 && Inspector::inspectKey() == 7 && Inspector::inspectTag() == 10);

// Match each out-of-line body to its own overload, in both declaration orders.
struct ReaderPair : Root {
    constexpr int read() const;
    constexpr int read();
    constexpr int read(int);
    constexpr int read(int) const;
};
constexpr int ReaderPair::read() const { return Origin::id(); }
constexpr int ReaderPair::read() { return Origin::tag(); }
constexpr int ReaderPair::read(int) { return ViaNamespace::id(); }
constexpr int ReaderPair::read(int) const { return Forward::id(); }
constexpr ReaderPair fixedReader{};
static_assert(fixedReader.read() == 6 && ReaderPair{}.read() == 7);
static_assert(fixedReader.read(1) == 3 && ReaderPair{}.read(1) == 2);

namespace Library {
struct Auditor;
namespace detail {
class Record {
    friend struct Library::Auditor;
    using Key = Root;
    static constexpr int tag() { return 12; }
};
}
struct Auditor {
    static constexpr int inspectSecret() { return detail::Record::Key::tag(); }
    static constexpr int inspectRecord() { return detail::Record::tag(); }
};
static_assert(Auditor::inspectSecret() == 7 && Auditor::inspectRecord() == 12);
}

// A same-named class must not hide the global friend of Vault.
namespace Unrelated { struct Inspector {}; }

struct Channel {
    friend struct Trusted;
    constexpr int tag() const { return 15; }
    static constexpr int id() { return 16; }
};
struct Bridge : protected Channel {};
using Endpoint = Bridge;
struct Trusted : Bridge {
    constexpr int inheritedTag(const Trusted& peer) const { return peer.tag(); }
    constexpr int qualifiedTag(const Endpoint& bridge) const { return bridge.Channel::tag(); }
    static constexpr int staticId(const Endpoint& bridge) { return bridge.id(); }
};
static_assert(Trusted{}.inheritedTag(Trusted{}) == 15);
static_assert(Trusted{}.qualifiedTag(Bridge{}) == 15 && Trusted::staticId(Bridge{}) == 16);

namespace Outer {
struct Peer;
namespace Inner {
class Host {
    // [namespace.memdef] Unqualified elaborated friend lookup stops here.
    friend struct Peer;
    static constexpr int id() { return 17; }
};
using Private = Host;
struct Peer { static constexpr int readPrivate() { return Private::id(); } };
static_assert(Peer::readPrivate() == 17);
}
}

namespace Archive {
struct Entry { static constexpr int id() { return 18; } };
struct Fallback { static constexpr int id() { return 19; } };
using Private = Fallback;
class Registry {
    using Private = Entry;
public:
    struct Reader {
        static constexpr int lookup();
        static constexpr int unqualified();
        struct Nested { static constexpr int lookupNested(); };
    };
};
constexpr int Registry::Reader::lookup() { return Registry::Private::id(); }
constexpr int Registry::Reader::unqualified() { return Private::id(); }
constexpr int Registry::Reader::Nested::lookupNested() { return Registry::Private::id(); }
static_assert(Registry::Reader::lookup() == 18);
static_assert(Registry::Reader::unqualified() == 18);
static_assert(Registry::Reader::Nested::lookupNested() == 18);

struct KeyBase {
protected:
    using Token = Entry;
};
struct KeyHolder : KeyBase {
    struct Nested {
        static constexpr int fromBase() { return KeyBase::Token::id(); }
        static constexpr int fromDerived() { return KeyHolder::Token::id(); }
    };
};
static_assert(KeyHolder::Nested::fromBase() == 18);
static_assert(KeyHolder::Nested::fromDerived() == 18);
}
