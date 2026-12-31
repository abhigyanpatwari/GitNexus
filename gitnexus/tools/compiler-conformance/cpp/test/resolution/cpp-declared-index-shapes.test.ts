import { expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';
import { assertIndexOperands } from '../../../../../test/helpers/assert-index-operands.js';

const qualifiedResult = useFixture(
  'cpp-subscript-result-object',
  {
    'Values.cpp': `struct User { void change(); void edit() &; void consume() &&; };
template<class T> struct Values { T operator[](int); };
void immutable(Values<User const>& xs) { xs[0].change(); }
void unstable(Values<volatile User>& xs) { xs[0].change(); }
void mutableValue(Values<User>& xs) { xs[0].change(); }
void temporary(Values<User>& xs) { xs[0].edit(); }
void consumed(Values<User>& xs) { xs[0].consume(); }`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('checks the implicit object of a method on a by-value subscript result', () => {
  const calls = getRelationships(qualifiedResult(), 'CALLS');
  expect(calls.map(({ source, target }) => `${source}.${target}`).sort()).toEqual([
    'consumed.consume',
    'mutableValue.change',
  ]);
});

const declaredSource = `struct User { int save(); };
struct Actual { int save(); };
namespace lib { template<class T> struct vector { Actual operator[](int); }; }
struct Catalog { lib::vector<User> values; };
int byField(Catalog& c) { return c.values[0].save(); }
int byValue(lib::vector<User> xs) { return xs[0].save(); }
namespace dependent { template<class Actual> struct vector { Actual operator[](int); }; }
int shadow(dependent::vector<int> xs) { return xs[0].save(); }
namespace hidden { template<class T> struct vector { private: Actual operator[](int); }; }
int inaccessible(hidden::vector<User> xs) { return xs[0].save(); }
namespace custom {
template<class T> struct deque { Actual operator[](int); };
template<> struct deque<User> { int operator[](int); };
}
int specialized(custom::deque<User> xs) { return xs[0].save(); }
`;
const declared = useFixture(
  'cpp-qualified-subscript',
  { 'Index.cpp': declaredSource },
  {
    workerPoolSize: 1,
    skipGraphPhases: true,
  },
);

it('uses a fixed subscript result instead of a qualified container’s type argument', () => {
  const graph = declared();
  assertIndexOperands(graph, 'Index.cpp', declaredSource, ['byField', 'byValue']);
  for (const edge of getRelationships(graph, 'CALLS').filter((edge) => edge.target === 'save')) {
    expect(edge.rel.targetId).toBe('Method:Index.cpp:Actual.save#0');
  }
});

const source = `#include <map>
#include <string>
#include <tuple>
#include <vector>
struct User { int save() const { return 7; } };
struct Other { int save() const { return 8; } };
struct Blocked { private: User operator[](int); };
struct Deleted { User operator[](int) = delete; };
struct Mutable { User operator[](int); };
struct ByRef { User operator[](int&); };
struct Qualified { User operator[](int); Other operator[](int) const; };
struct Overloaded { User operator[](int); Other operator[](long); };
int wrongPrivate(Blocked xs) { return xs[0].save(); }
int wrongDeleted(Deleted xs) { return xs[0].save(); }
int wrongConst(const Mutable& xs) { return xs[0].save(); }
int wrongRef(ByRef xs) { return xs[0].save(); }
int ambiguousKey(Overloaded xs) { return xs[1.0].save(); }
int wrongVolatile(volatile Qualified& xs) { return xs[0].save(); }
int rightMutable(Qualified& xs) { return xs[0].save(); }
int rightReadOnly(const Qualified& xs) { return xs[0].save(); }
int rightDeclared(Overloaded xs) { return xs[0L].save(); }
struct Key { bool operator<(const Key&) const; };
struct Catalog { :: std :: vector<User> items; };
int rightSpacedNamespace(Catalog& catalog) { return catalog.items[0].save(); }
int wrongSpacedNamespace(Catalog& catalog) { return catalog.items["key"].save(); }
namespace other { template<class T> struct vector { int operator[](int); }; }
struct CustomCatalog { other::vector<User> items; };
int wrongCustomField(CustomCatalog& catalog) { return catalog.items[0].save(); }
int wrongCustomValue(other::vector<User> items) { return items[0].save(); }
struct Shadow { enum { Flag = false }; template<bool Flag = true> explicit(Flag) operator int() const; };
int wrongShadow(std::vector<User> items, Shadow key) { return items[key].save(); }
struct Converts { operator int() const { return 0; } };
struct PointerOnly { operator int*() const; };
struct MixedConversions { operator int*() const; operator int() const; };
class SplitIndex {
    operator int() const;
public:
    operator int*() const;
    int rightMixedMember(std::vector<User> xs, SplitIndex key) { return xs[key].save(); }
    int rightMixedOutside(std::vector<User> xs, SplitIndex key);
};
int SplitIndex::rightMixedOutside(std::vector<User> xs, SplitIndex key) { return xs[key].save(); }
class SplitPointer {
    operator int*() const;
public:
    operator int() const;
    int rightMixedPointer(std::map<int*,User> xs, SplitPointer key) { return xs[key].save(); }
};
class PrivateIndex {
  operator int() const;
public:
  int rightPrivateMember(std::vector<User> xs, PrivateIndex key) { return xs[key].save(); }
  int rightOutsideMember(std::vector<User> xs, PrivateIndex key);
};
int PrivateIndex::rightOutsideMember(std::vector<User> xs, PrivateIndex key) { return xs[key].save(); }
struct ProtectedIndex { protected: operator int() const; };
struct DeletedIndex { operator int() const = delete; };
class MixedIndex { operator char() const; public: operator int() const; };
struct ExplicitKey { explicit operator int() const { return 0; } };
struct AlwaysExplicit { explicit(true) operator int() const; };
struct SumExplicit { explicit(1 + 0) operator int() const; };
struct SumImplicit { explicit(0 + 0) operator int() const; };
struct LargeImplicit { explicit(40000 == 0) operator int() const; };
struct LargeExplicit { explicit(40000 > 32767) operator int() const; };
struct Sum { explicit(40000 + 0 == 40000) operator int() const; };
struct LargerSum { explicit(40000 + 30000 != 70000) operator int() const; };
constexpr bool enabled = true;
struct Product { explicit(2 * 3 == 0) operator int() const; };
struct Quotient { explicit(9 / 3 != 3) operator int() const; };
struct Remainder { explicit(7 % 3 == 0) operator int() const; };
struct Selected { explicit(enabled ? false : true) operator int() const; };
struct Restricted { explicit(enabled && (6 & 2) != 0) operator int() const; };
struct Dependent { explicit(sizeof(long) == 8) operator int() const; };
struct MaybePointer { operator int() const; explicit(sizeof(long) == 4) operator int*() const; };
struct MaybeNumber { operator int*() const; explicit(sizeof(long) == 4) operator int() const; };
class PrivateConditional {
    explicit(sizeof(long) == 4) operator int*() const;
public:
    operator int() const;
    int unknownPrivatePointer(std::map<int*,User> xs, PrivateConditional k) { return xs[k].save(); }
};
struct Wrapping { explicit(4294967295u + 1u == 0) operator int() const; };
struct Precise { explicit(9007199254740992 == 9007199254740993) operator int() const; };
struct Full { explicit(18446744073709551615ULL == 0) operator int() const; };
struct Hex { explicit(0xffff'ffff'ffff'ffff != 18446744073709551615u) operator int() const; };
struct Upper { explicit(18446744073709551615ULL > 0) operator int() const; };
struct TooLarge { explicit(18446744073709551616ULL == 0) operator int() const; };
struct HexExplicit { explicit(0x1u) operator int() const; };
struct BinaryExplicit { explicit((0b0'1ULL)) operator int() const; };
struct ZeroKey { explicit(0x0u) operator int() const; };
struct ImplicitKey { explicit(false) operator int() const; };
struct MixedKey { explicit operator int() const; operator short() const; };
struct AcceptsInt { AcceptsInt(int); bool operator<(const AcceptsInt&) const; };
struct ConvertsToKey { operator Key() const; };
enum class Mode;
enum class Mode { first };
enum Mode elaborated;
enum class Opaque;
enum Legacy : int;
enum Legacy : int { first };
template<class T> struct Bag { T& operator[](const Key&); };
template<class K,class V> struct Generic { V& operator[](const K&); };
int indexValue() { return 1; }
constexpr int K = 1;
int tupleOffset(std::tuple<User, User> xs, int n) { return xs[n].save(); }
int wrongFormatted(std::vector<User> xs, int n) { return xs[std::to_string(n)].save(); }
int rightFormatted(std::map<std::string,User> xs, int n) { return xs[std::to_string(n)].save(); }
int wrongCast(std::map<int*,User> xs) { return xs[static_cast<short>(2)].save(); }
int rightCast(std::vector<User> xs) { return xs[static_cast<short>(2)].save(); }
int wrongCall(std::map<int*,User> xs) { return xs[indexValue()].save(); }
int wrongFunction(std::vector<User> xs) { return xs[indexValue].save(); }
int rightFunction(std::map<bool,User> xs) { return xs[indexValue].save(); }
int wrongClassPointer(std::map<User*,User> xs, Key* p) { return xs[p].save(); }
int rightClassPointer(std::map<Key*,User> xs, Key* p) { return xs[p].save(); }
int wrongSignedPointer(std::map<signed char*,User> xs, char* p) { return xs[p].save(); }
int wrongPlainPointer(std::map<char*,User> xs, signed char* p) { return xs[p].save(); }
int rightSignedPointer(std::map<signed char*,User> xs, signed char* p) { return xs[p].save(); }
int rightSignedKey(std::map<int*, User> xs, signed int* p) { return xs[p].save(); }
int rightSignedMap(std::map<signed int*, User> xs, int* p) { return xs[p].save(); }
int wrongNestedKey(std::map<int**, User> xs, char** p) { return xs[p].save(); }
int wrongDepth(std::map<int**, User> xs, int* p) { return xs[p].save(); }
int wrongNestedConst(std::map<const int**, User> xs, int** p) { return xs[p].save(); }
int wrongNestedDrop(std::map<int**, User> xs, const int** p) { return xs[p].save(); }
int wrongLocalNested(std::map<int**, User> xs) { char** p = nullptr; return xs[p].save(); }
int wrongNestedCast(std::map<int**, User> xs) { return xs[static_cast<char**>(nullptr)].save(); }
int rightNestedKey(std::map<int**, User> xs, signed int** p) { return xs[p].save(); }
int rightQualifiedKey(std::map<const int* const*, User> xs, int** p) { return xs[p].save(); }
int rightVoidKey(std::map<void*, User> xs, int** p) { return xs[p].save(); }
int wrongCapturing(std::map<bool,User> xs, int n) { return xs[([n] { return n; })].save(); }
int rightCaptureless(std::map<bool,User> xs) { return xs[([] { return 0; })].save(); }
int rightSignedByte(std::vector<User> xs) { return xs[static_cast<signed char>(1)].save(); }
int wrongSignedByte(std::map<int*,User> xs) { return xs[static_cast<signed char>(1)].save(); }
int wrongConvertedPtr(std::map<int*,User> xs) { return xs[Converts{}].save(); }
int wrongConvertedString(std::map<std::string,User> xs) { return xs[Converts{}].save(); }
int wrongConvertedKey(std::map<Key,User> xs) { return xs[Converts{}].save(); }
int wrongEnumPointer(std::map<int*,User> xs) { return xs[Mode::first].save(); }
int rightConvertedBool(std::map<bool,User> xs) { return xs[Converts{}].save(); }
int rightKeyConversion(std::map<Key,User> xs) { return xs[ConvertsToKey{}].save(); }
int wrongConstant(std::map<int*,User> xs) { return xs[K].save(); }
int wrongEnum(std::vector<User> xs) { return xs[Mode::first].save(); }
int wrongEnumValue(std::vector<User> xs, Mode key) { return xs[key].save(); }
int wrongForward(std::vector<User> xs, Opaque key) { return xs[key].save(); }
int wrongLegacyPointer(std::map<int*,User> xs, Legacy key) { return xs[key].save(); }
int rightEnum(std::vector<User> xs) { return xs[Legacy::first].save(); }
int rightEnumKey(std::map<Mode,User> xs, Mode key) { return xs[key].save(); }
int wrongClass(std::vector<User> xs, Key key) { return xs[key].save(); }
int rightConverted(std::vector<User> xs, Converts key) { return xs[key].save(); }
int wrongPointerOnly(std::vector<User> xs, PointerOnly key) { return xs[key].save(); }
int wrongRawPointerOnly(User* xs, PointerOnly key) { return xs[key].save(); }
int rightPointerMap(std::map<int*, User> xs, PointerOnly key) { return xs[key].save(); }
int rightMixedConversions(std::vector<User> xs, MixedConversions key) { return xs[key].save(); }
int rightExternalPointer(std::map<int*,User> xs, SplitIndex key) { return xs[key].save(); }
int rightExternalIndex(std::vector<User> xs, SplitPointer key) { return xs[key].save(); }
int wrongMixedPrivate(std::vector<User> xs, SplitIndex key) { return xs[key].save(); }
int wrongMixedPointer(std::map<int*,User> xs, SplitPointer key) { return xs[key].save(); }
int wrongPrivateIndex(std::map<int,User> xs, PrivateIndex key) { return xs[key].save(); }
int wrongPrivateVector(std::vector<User> xs, PrivateIndex key) { return xs[key].save(); }
int wrongProtectedIndex(std::vector<User> xs, ProtectedIndex key) { return xs[key].save(); }
int wrongDeletedIndex(std::vector<User> xs, DeletedIndex key) { return xs[key].save(); }
int rightPublicCast(std::map<int,User> xs, MixedIndex key) { return xs[key].save(); }
int wrongExplicit(std::vector<User> xs, ExplicitKey key) { return xs[key].save(); }
int wrongAlwaysExplicit(std::vector<User> xs, AlwaysExplicit key) { return xs[key].save(); }
int wrongSumExplicit(std::vector<User> xs, SumExplicit key) { return xs[key].save(); }
int rightSumImplicit(std::vector<User> xs, SumImplicit key) { return xs[key].save(); }
int rightLargeImplicit(std::vector<User> xs, LargeImplicit key) { return xs[key].save(); }
int wrongLargeExplicit(std::vector<User> xs, LargeExplicit key) { return xs[key].save(); }
int wrongSum(std::vector<User> xs, Sum key) { return xs[key].save(); }
int rightLargerSum(std::vector<User> xs, LargerSum key) { return xs[key].save(); }
int wrongWrapping(std::vector<User> xs, Wrapping key) { return xs[key].save(); }
int rightProduct(std::vector<User> xs, Product key) { return xs[key].save(); }
int rightQuotient(std::map<int,User> xs, Quotient key) { return xs[key].save(); }
int rightRemainder(std::vector<User> xs, Remainder key) { return xs[key].save(); }
int rightSelected(std::vector<User> xs, Selected key) { return xs[key].save(); }
int wrongRestricted(std::vector<User> xs, Restricted key) { return xs[key].save(); }
int unknownWidth(std::vector<User> xs, Dependent key) { return xs[key].save(); }
int unknownMap(std::map<int,User> xs, Dependent key) { return xs[key].save(); }
int unknownPointer(std::map<int*,User> xs, MaybePointer key) { return xs[key].save(); }
int unknownNumber(std::vector<User> xs, MaybeNumber key) { return xs[key].save(); }
int unknownNumberMap(std::map<int,User> xs, MaybeNumber key) { return xs[key].save(); }
int rightKnownNumber(std::vector<User> xs, MaybePointer key) { return xs[key].save(); }
int rightKnownMap(std::map<int,User> xs, MaybePointer key) { return xs[key].save(); }
int rightKnownPointer(std::map<int*,User> xs, MaybeNumber key) { return xs[key].save(); }
int rightIdentity(std::map<Dependent,User> xs, Dependent key) { return xs[key].save(); }
int rightPrecise(std::vector<User> xs, Precise key) { return xs[key].save(); }
int rightFull(std::vector<User> xs, Full key) { return xs[key].save(); }
int rightHex(std::vector<User> xs, Hex key) { return xs[key].save(); }
int wrongUpper(std::vector<User> xs, Upper key) { return xs[key].save(); }
int wrongOversize(std::vector<User> xs, TooLarge key) { return xs[key].save(); }
int wrongNullBool(std::map<bool,User> xs) { return xs[nullptr].save(); }
int wrongHexExplicit(std::vector<User> xs, HexExplicit key) { return xs[key].save(); }
int wrongBinaryExplicit(std::vector<User> xs, BinaryExplicit key) { return xs[key].save(); }
int rightZeroKey(std::vector<User> xs, ZeroKey key) { return xs[key].save(); }
int rightImplicit(std::vector<User> xs, ImplicitKey key) { return xs[key].save(); }
int rightMixedKey(std::vector<User> xs, MixedKey key) { return xs[key].save(); }
int wrongKeyClass(std::map<Key,User> xs) { return xs[24].save(); }
int rightConstruct(std::map<AcceptsInt,User> xs) { return xs[24].save(); }
int rightConversion(std::map<Key,User> xs, ConvertsToKey k) { return xs[k].save(); }
int wrongOperator(Bag<User> xs) { return xs[1].save(); }
int rightOperator(Bag<User> xs, Key key) { return xs[key].save(); }
int wrongGeneric(Generic<Key,User> xs) { return xs[0].save(); }
int rightGeneric(Generic<Key,User> xs, Key key) { return xs[key].save(); }
`;
const result = useFixture(
  'cpp-declared-index-shapes',
  { 'Shapes.cpp': source },
  {
    workerPoolSize: 1,
    skipGraphPhases: true,
  },
);

it('checks native and declared C++ subscript shapes without dropping implicit conversions', () => {
  assertIndexOperands(result(), 'Shapes.cpp', source, [
    'rightCaptureless',
    'rightCast',
    'rightClassPointer',
    'rightConstruct',
    'rightConversion',
    'rightConverted',
    'rightConvertedBool',
    'rightDeclared',
    'rightEnum',
    'rightEnumKey',
    'rightExternalIndex',
    'rightExternalPointer',
    'rightFormatted',
    'rightFull',
    'rightFunction',
    'rightGeneric',
    'rightHex',
    'rightIdentity',
    'rightImplicit',
    'rightKeyConversion',
    'rightKnownMap',
    'rightKnownNumber',
    'rightKnownPointer',
    'rightLargeImplicit',
    'rightLargerSum',
    'rightMixedConversions',
    'rightMixedKey',
    'rightMixedMember',
    'rightMixedOutside',
    'rightMixedPointer',
    'rightMutable',
    'rightNestedKey',
    'rightOperator',
    'rightOutsideMember',
    'rightPointerMap',
    'rightPrecise',
    'rightPrivateMember',
    'rightProduct',
    'rightPublicCast',
    'rightQualifiedKey',
    'rightQuotient',
    'rightReadOnly',
    'rightRemainder',
    'rightSelected',
    'rightSignedByte',
    'rightSignedKey',
    'rightSignedMap',
    'rightSignedPointer',
    'rightSpacedNamespace',
    'rightSumImplicit',
    'rightVoidKey',
    'rightZeroKey',
  ]);
});

const accessHeader = `struct User { int save() const { return 1; } };
namespace B {
class Box {
  operator int() const { return 0; }
public:
  int rightInside(User* xs, Box key) { return xs[key].save(); }
  int rightInline(User* xs, B::Box key) { return xs[key].save(); }
  int rightOutOfLine(User* xs, B::Box key);
};
}
namespace A {
struct Box {
  int wrongOwner(User* xs, B::Box key) { return xs[key].save(); }
  int wrongOutOfLine(User* xs, B::Box key);
};
}`;
const accessSource = `#include "Types.hpp"
int B::Box::rightOutOfLine(User* xs, B::Box key) { return xs[key].save(); }
int A::Box::wrongOutOfLine(User* xs, B::Box key) { return xs[key].save(); }
int wrongOutside(User* xs, B::Box key) { return xs[key].save(); }
`;
const accessFixture = useFixture(
  'cpp-index-conversion-owner',
  { 'Types.hpp': accessHeader, 'Input.cpp': accessSource },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('grants private index conversions only to the declaring class across namespaces and files', () => {
  const accepted = ['rightInline', 'rightInside', 'rightOutOfLine'];
  assertIndexOperands(accessFixture(), 'Types.hpp', accessHeader, accepted);
  assertIndexOperands(accessFixture(), 'Input.cpp', accessSource, accepted);
});
