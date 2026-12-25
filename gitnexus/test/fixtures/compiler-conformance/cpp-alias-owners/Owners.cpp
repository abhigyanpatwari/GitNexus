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
