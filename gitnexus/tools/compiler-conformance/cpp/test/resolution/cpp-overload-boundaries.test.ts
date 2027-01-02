import {
  describe,
  expect,
  it,
  getRelationships,
  getResolutionOutcomes,
  useFixture,
} from '../../../support/fixtures.js';

const source = `const int globalNumber = 1;
struct Constructible { Constructible(int) {} };
struct Derived : Constructible { using Constructible::Constructible; };
int mutableDest(Derived&) { return 1; }
int mutableDest(...) { return 2; }
int mutableProbe() { return mutableDest(7); }
int constDest(const Derived&) { return 3; }
int constDest(...) { return 4; }
int constProbe() { return constDest(7); }
struct BoolPack { template<class... Ts, bool B=true> BoolPack(int,Ts...){} };
int booleanDest(BoolPack) {return 5;}
int booleanDest(...) {return 6;}
int boolProbe(){return booleanDest(7);}
struct UnsignedPack { template<class... Ts, unsigned N=3> UnsignedPack(int,Ts...){} };
int unsignedDest(UnsignedPack) {return 7;}
int unsignedDest(...) {return 8;}
int unsignedProbe(){return unsignedDest(7);}
struct DefaultClass {};
struct ClassPack { template<class T=DefaultClass, class... Ts> ClassPack(int,Ts...){} };
int classDest(ClassPack) {return 9;}
int classDest(...) {return 10;}
int classProbe(){return classDest(7);}
int inheritedOnly(const Derived&) { return 11; }
int inheritedProbe() { return inheritedOnly(7); }
int globalPick(int&) { return 1; }
int globalPick(const int&) { return 2; }
int globalSite() { return globalPick(globalNumber); }
int localSite() { int globalNumber = 2; return globalPick(globalNumber); }

int numeric(int) { return 1; }
int numeric(...) { return 2; }
int smallInteger(signed char value) { return numeric(value); }
int wideNumber(long double value) { return numeric(value); }
int truth(bool) { return 1; }
int truth(...) { return 2; }
int nullSite() { return truth(nullptr); }

int address(int*) { return 1; }
int address(...) { return 2; }
int zeroLiteral() { return address(0); }
// Value-initialized integers. g++ 14.2 (c++11 to c++23, also -pedantic-errors) binds
// address(int{}), address(int()), address(long{}) and address(unsigned()) to address(int*),
// clang++ 21 binds them to address(...), and the standard ([conv.ptr]: an integer literal
// with value zero) agrees with clang++. The compilers disagree, so the calls are refused.
// Both agree on char{}, bool{}, and on literal 0, which is a null pointer constant.
int valueInitialized() { return address(int{}); }
int valueInitializedParens() { return address(int()); }
int longValueInitialized() { return address(long{}); }
int shortValueInitialized() { return address(short{}); }
int unsignedValueInitialized() { return address(unsigned{}); }
int unsignedParens() { return address(unsigned()); }
int charValueInitialized() { return address(char{}); }
int boolValueInitialized() { return address(bool{}); }
int pickScalar(int) { return 1; }
int pickScalar(double) { return 2; }
int scalarValueInitialized() { return pickScalar(int{}); }
int text(const char*) { return 1; }
int text(...) { return 2; }
int literalSite() { return text("text"); }

struct Box { Box(int, int = 0) {} };
int convert(Box) { return 1; }
int convert(...) { return 2; }
int constructorSite() { return convert(1); }
struct ConvBase { operator int() const { return 1; } };
struct ConvChild : ConvBase { operator int() const { return 2; } };
struct ConvOther : ConvBase { operator long() const { return 3; } };
struct ConvLvalue : ConvBase { operator int() & { return 4; } };
int takeConverted(int) { return 1; }
int takeConverted(...) { return 2; }
int hiddenBaseOperator(ConvChild d) { return takeConverted(d); }
int hiddenOnTemporary() { return takeConverted(ConvLvalue{}); }
int differentBaseOperator(ConvOther d) { return takeConverted(d); }
struct ClassTarget {};
struct ClassBase { operator ClassTarget() const { return {}; } };
struct ClassChild : ClassBase { operator ClassTarget() const { return {}; } };
struct ClassLvalue : ClassBase { operator ClassTarget() & { return {}; } };
int takeClass(ClassTarget) { return 1; }
int takeClass(...) { return 2; }
int hiddenClassOperator(ClassChild d) { return takeClass(d); }
int hiddenClassTemporary() { return takeClass(ClassLvalue{}); }
int selectWidth(int) { return 1; }
int selectWidth(long) { return 2; }
int narrowWidth() { return selectWidth(1); }
int wideWidth() { return selectWidth(1L); }
struct WideBase { operator unsigned long int() const { return 1; } };
struct WideChild : WideBase { operator long unsigned() const { return 2; } };
struct WideRestricted : WideBase { operator long unsigned() & { return 3; } };
int takeWide(unsigned long n) { return n; }
int takeWide(...) { return 4; }
int reorderedType() { return takeWide(WideChild{}); }
int reorderedLvalue() { return takeWide(WideRestricted{}); }
struct Switch { explicit(false) operator int() const { return 1; } };
int operatorSite() { return numeric(Switch{}); }
struct ZeroExplicit { explicit(0) ZeroExplicit(int) {} };
int convertZero(ZeroExplicit) { return 1; }
int convertZero(...) { return 2; }
int explicitZero() { return convertZero(2); }
constexpr bool condition = false;
struct Conditional { explicit(condition) operator int() const { return 1; } };
int conditionalOperator() { return numeric(Conditional{}); }
constexpr bool noExplicit = false;
constexpr bool isExplicit = true;
const bool constNo = false;
constexpr bool zero = 0;
struct ConstantNo { explicit(noExplicit) operator int() const { return 1; } };
struct ConstantYes { explicit(isExplicit) operator int() const { return 1; } };
struct ConstNo { explicit(constNo) operator int() const { return 1; } };
struct IntegerNo { explicit(zero) operator int() const { return 1; } };
int constantNo() { return numeric(ConstantNo{}); }
int constantYes() { return numeric(ConstantYes{}); }
int constNoSite() { return numeric(ConstNo{}); }
int integerNo() { return numeric(IntegerNo{}); }
template <bool B> struct Dependent { explicit(B) operator int() const { return 1; } };
int dependentExplicit() { return numeric(Dependent<false>{}); }
constexpr bool shadowed = false;
namespace inner { constexpr bool shadowed = true; struct Shadow { explicit(shadowed) operator int() const { return 1; } }; }
int shadowedExplicit() { return numeric(inner::Shadow{}); }
enum { outerFlag = true };
template <bool outerFlag> struct NestedSwitch { explicit(outerFlag) operator int() const { return 1; } };
int hiddenEnumerator() { return numeric(NestedSwitch<false>{}); }

enum Plain { One };
enum class Scoped { One };
int enumSite(Plain x) { return numeric(x); }
int scopedSite(Scoped x) { return numeric(x); }
int exactEnum(Plain) { return 1; }
int exactEnum(int) { return 2; }
int enumIdentity(Plain x) { return exactEnum(x); }

namespace Other { enum Which { one }; }
namespace Own {
  enum class Which { one };
  int scopedChoice(int) { return 1; }
  int scopedChoice(...) { return 2; }
  int scopedShadow(Which x) { return scopedChoice(x); }
}

int declared(long) { return 1; }
namespace outer {
  int beforeDeclaration() { return declared(1); }
  int declared(int) { return 2; }
}

int fallback(...) { return 2; }
template<class U> int fallback(U&&) { return 1; }
int dependentConversion(int x) { return fallback(x); }
int forwardRank(double) { return 2; }
template<class T> int forwardRank(T&&) { return 1; }
int forwardLiteral() { return forwardRank(1); }
int forwardNamed(int n) { return forwardRank(n); }
struct Payload {};
template<class T> int forwardObject(T&&) { return 1; }
int forwardObject(...) { return 2; }
int forwardNamedClass() { Payload p; return forwardObject(p); }
int forwardConstClass() { const Payload p{}; return forwardObject(p); }
int forwardPointer(int* p) { return forwardObject(p); }
int forwardConstPointer(const Payload* p) { return forwardObject(p); }
// Distinct reference shapes keep int and long from sharing a graph key.
int sizeRank(int&&) { return 1; }
int sizeRank(const long&) { return 2; }
int sizeRank(unsigned long) { return 3; }
int signedSize() { return sizeRank(2z); }
int unsignedSize() { return sizeRank(0b1'0Zu); }

struct Upper {};
struct Lower : Upper {};
int takeBase(Upper&) { return 1; }
int takeBase(...) { return 2; }
int inheritedConversion(Lower& x) { return takeBase(x); }
int takePointer(Upper*) { return 1; }
int takePointer(...) { return 2; }
int inheritedPointer(Lower* x) { return takePointer(x); }
int encoded(wchar_t) { return 1; }
int encoded(int) { return 2; }
int wideChar() { return encoded(L'x'); }
int utf8(char8_t) { return 1; }
int utf8(int) { return 2; }
int utf8Char() { return utf8(u8'x'); }
int utf16(char16_t) { return 1; }
int utf16(int) { return 2; }
int utf16Char() { return utf16(u'x'); }
int utf32(char32_t) { return 1; }
int utf32(int) { return 2; }
int utf32Char() { return utf32(U'x'); }
int multichar(int) { return 1; }
int multichar(char) { return 2; }
int multicharLiteral() { return multichar('xy'); }
int best(Upper&) { return 1; }
int best(const Lower&) { return 2; }
int derivedIdentity(Lower& x) { return best(x); }
int erase(Upper*) { return 1; }
int erase(void*) { return 2; }
int addressOfScalar() { int x=1; return erase(&x); }
int conversionSequence() { return convert(1.5); }
struct Number { operator int() const { return 1; } };
int floating(double) { return 1; }
int floating(...) { return 2; }
int conversionResult(Number n) { return floating(n); }

int pick_exactExtent(const char (&)[5]) { return 1; }
int pick_exactExtent(...) { return 2; }
int exactExtent() { return pick_exactExtent("text"); }
int cvExtent(const char (&)[5]) { return 1; }
int cvExtent(const volatile char (&)[5]) { return 2; }
int preferredLiteralRef() { return cvExtent("text"); }
int pick_wrongExtent(const char (&)[4]) { return 1; }
int pick_wrongExtent(...) { return 2; }
int wrongExtent() { return pick_wrongExtent("text"); }
int pick_exactWide(const wchar_t (&)[5]) { return 1; }
int pick_exactWide(...) { return 2; }
int exactWide() { return pick_exactWide(L"text"); }
int pick_pointerLvalue(const char*&) { return 1; }
int pick_pointerLvalue(...) { return 2; }
int pointerLvalue() { return pick_pointerLvalue("text"); }
int pick_pointerRvalue(const char*&&) { return 1; }
int pick_pointerRvalue(...) { return 2; }
int pointerRvalue() { return pick_pointerRvalue("text"); }
int pick_concatenatedExtent(const char (&)[5]) { return 1; }
int pick_concatenatedExtent(...) { return 2; }
int concatenatedExtent() { return pick_concatenatedExtent("te" "xt"); }
int pick_zeroExtent(const char (&)[1]) { return 1; }
int pick_zeroExtent(...) { return 2; }
int zeroExtent() { return pick_zeroExtent(""); }

`;

const stringTypes = `#include <string>
struct string {};
int shadow(string) { return 1; }
int shadow(...) { return 2; }
int customString() { return shadow("text"); }
int narrow(std::string) { return 1; }
int narrow(...) { return 2; }
int ordinaryString() { return narrow("text"); }
int wide(std::wstring) { return 1; }
int wide(...) { return 2; }
int narrowToWide() { return wide("text"); }
int wideToWide() { return wide(L"text"); }
`;

const receivers = `int leftBody() { return 1; }
int rightBody() { return 2; }
struct Visit {
  int which() &;
  int which() &&;
};
int Visit::which() & { return leftBody(); }
int Visit::which() && { return rightBody(); }
int named(Visit& v) { return v.which(); }
int braced() { return Visit{}.which(); }
int parens() { return Visit().which(); }
`;

// Only a const-qualified lvalue-ref member binds a temporary: g++ and clang++ reject the call
// ("passing 'Object' as 'this' argument discards qualifiers") for const volatile &.
const rejected = `struct Object {
  int only() const volatile & { return 1; }
};
int callTemporary() { return Object{}.only(); }
`;

const ambiguous = `struct B;
struct A { operator B() const; };
struct B { B(A) {} };
A::operator B() const { return B(*this); }
int compete(B) { return 1; }
int compete(...) { return 2; }
int constructorOrFunction(A a) { return compete(a); }
struct C { C(long) {} C(double) {} };
int convertTwice(C) { return 1; }
int convertTwice(...) { return 2; }
int competingConstructors() { return convertTwice(1); }
struct D { operator int() const = delete; };
int rejectedConversion(int) { return 1; }
int rejectedConversion(...) { return 2; }
int deletedConversion(D x) { return rejectedConversion(x); }
int soleConversion(int) { return 1; }
int onlyDeletedConversion(D x) { return soleConversion(x); }
`;

const rejectedStringArrays = `int pick_arrayOrPointer(const char (&)[5]) { return 1; }
int pick_arrayOrPointer(const char*) { return 2; }
int arrayOrPointer() { return pick_arrayOrPointer("text"); }
int pick_badArrayOnly(const char (&)[4]) { return 1; }
int badArrayOnly() { return pick_badArrayOnly("text"); }
`;

const selected = [
  ['hiddenBaseOperator', 'takeConverted', 'int takeConverted(int)'],
  ['hiddenOnTemporary', 'takeConverted', 'int takeConverted(...)'],
  ['differentBaseOperator', 'takeConverted', 'int takeConverted(int)'],
  ['hiddenClassOperator', 'takeClass', 'int takeClass(ClassTarget)'],
  ['hiddenClassTemporary', 'takeClass', 'int takeClass(...)'],
  ['narrowWidth', 'selectWidth', 'int selectWidth(int)'],
  ['wideWidth', 'selectWidth', 'int selectWidth(long)'],
  ['reorderedType', 'takeWide', 'int takeWide(unsigned long n)'],
  ['reorderedLvalue', 'takeWide', 'int takeWide(...)'],
  ['dependentConversion', 'fallback', 'template<class U> int fallback(U&&)'],
  ['forwardLiteral', 'forwardRank', 'template<class T> int forwardRank(T&&)'],
  ['forwardNamed', 'forwardRank', 'template<class T> int forwardRank(T&&)'],
  ['forwardNamedClass', 'forwardObject', 'template<class T> int forwardObject(T&&)'],
  ['forwardConstClass', 'forwardObject', 'template<class T> int forwardObject(T&&)'],
  ['forwardPointer', 'forwardObject', 'template<class T> int forwardObject(T&&)'],
  ['forwardConstPointer', 'forwardObject', 'template<class T> int forwardObject(T&&)'],
  ['signedSize', 'sizeRank', 'int sizeRank(const long&)'],
  ['unsignedSize', 'sizeRank', 'int sizeRank(unsigned long)'],
  ['mutableProbe', 'mutableDest', 'int mutableDest(...)'],
  ['classProbe', 'classDest', 'int classDest(ClassPack)'],
  ['boolProbe', 'booleanDest', 'int booleanDest(BoolPack)'],
  ['unsignedProbe', 'unsignedDest', 'int unsignedDest(UnsignedPack)'],
  ['exactExtent', 'pick_exactExtent', 'int pick_exactExtent(const char (&)[5])'],
  ['preferredLiteralRef', 'cvExtent', 'int cvExtent(const char (&)[5])'],
  ['wrongExtent', 'pick_wrongExtent', 'int pick_wrongExtent(...)'],
  ['exactWide', 'pick_exactWide', 'int pick_exactWide(const wchar_t (&)[5])'],
  ['pointerLvalue', 'pick_pointerLvalue', 'int pick_pointerLvalue(...)'],
  ['pointerRvalue', 'pick_pointerRvalue', 'int pick_pointerRvalue(const char*&&)'],
  [
    'concatenatedExtent',
    'pick_concatenatedExtent',
    'int pick_concatenatedExtent(const char (&)[5])',
  ],
  ['zeroExtent', 'pick_zeroExtent', 'int pick_zeroExtent(const char (&)[1])'],
  ['inheritedConversion', 'takeBase', 'int takeBase(Upper&)'],
  ['inheritedPointer', 'takePointer', 'int takePointer(Upper*)'],
  ['scopedShadow', 'scopedChoice', 'int scopedChoice(...)'],
  ['derivedIdentity', 'best', 'int best(const Lower&)'],
  ['addressOfScalar', 'erase', 'int erase(void*)'],
  ['wideChar', 'encoded', 'int encoded(wchar_t)'],
  ['utf8Char', 'utf8', 'int utf8(char8_t)'],
  ['utf16Char', 'utf16', 'int utf16(char16_t)'],
  ['utf32Char', 'utf32', 'int utf32(char32_t)'],
  ['multicharLiteral', 'multichar', 'int multichar(int)'],
  ['conversionSequence', 'convert', 'int convert(Box)'],
  ['conversionResult', 'floating', 'int floating(double)'],
  ['globalSite', 'globalPick', 'int globalPick(const int&)'],
  ['localSite', 'globalPick', 'int globalPick(int&)'],
  ['smallInteger', 'numeric', 'int numeric(int)'],
  ['wideNumber', 'numeric', 'int numeric(int)'],
  ['nullSite', 'truth', 'int truth(...)'],
  ['zeroLiteral', 'address', 'int address(int*)'],
  ['charValueInitialized', 'address', 'int address(...)'],
  ['boolValueInitialized', 'address', 'int address(...)'],
  ['scalarValueInitialized', 'pickScalar', 'int pickScalar(int)'],
  ['literalSite', 'text', 'int text(const char*)'],
  ['constructorSite', 'convert', 'int convert(Box)'],
  ['operatorSite', 'numeric', 'int numeric(int)'],
  // g++ -std=c++20 and clang++ agree: a literal or a named constant that is false makes
  // the conversion implicit (numeric(int)), a true one makes it explicit (numeric(...)).
  ['conditionalOperator', 'numeric', 'int numeric(int)'],
  ['constantNo', 'numeric', 'int numeric(int)'],
  ['constantYes', 'numeric', 'int numeric(...)'],
  ['constNoSite', 'numeric', 'int numeric(int)'],
  ['integerNo', 'numeric', 'int numeric(int)'],
  ['explicitZero', 'convertZero', 'int convertZero(ZeroExplicit)'],
  ['enumSite', 'numeric', 'int numeric(int)'],
  ['scopedSite', 'numeric', 'int numeric(...)'],
  ['enumIdentity', 'exactEnum', 'int exactEnum(Plain)'],
  ['beforeDeclaration', 'declared', 'int declared(long)'],
] as const;

describe('C++ overload conversion boundaries', () => {
  const fixture = useFixture(
    'cpp-overload-boundaries',
    {
      'calls.cpp': source,
      'rejected.cpp': rejected,
      'ambiguous.cpp': ambiguous,
      'receivers.cpp': receivers,
      'strings.cpp': stringTypes,
      'string-array-errors.cpp': rejectedStringArrays,
    },
    { skipGraphPhases: true },
  );

  it('records an unresolved inherited constructor conversion for the sole candidate', () => {
    const result = fixture();
    expect(
      getRelationships(result, 'CALLS').filter(
        (edge) => edge.source === 'inheritedProbe' && edge.target === 'inheritedOnly',
      ),
    ).toEqual([]);
    expect(getResolutionOutcomes(result)).toContainEqual(
      expect.objectContaining({
        name: 'inheritedOnly',
        kind: 'suppressed',
        reason: 'overload-unknown',
      }),
    );
  });

  it.each(selected)(
    '%s calls the declaration %s selected by the compiler',
    (caller, name, signature) => {
      const result = fixture();
      const row = source.split('\n').findIndex((line) => line.trim().startsWith(signature));
      expect(row).toBeGreaterThanOrEqual(0);
      const calls = getRelationships(result, 'CALLS').filter(
        (edge) => edge.source === caller && edge.target === name,
      );
      expect(
        calls.map(({ rel }) => result.graph.getNode(rel.targetId)?.properties.startLine),
      ).toEqual([row]);
    },
  );

  // g++ selects numeric(int) (dependentExplicit, its
  // condition is a template argument) and numeric(...) (shadowedExplicit, the nearer
  // `shadowed` is true). The index cannot prove those, so it records no edge.
  it.each([
    ['constProbe', 'constDest'],
    ['dependentExplicit', 'numeric'],
    ['shadowedExplicit', 'numeric'],
    ['hiddenEnumerator', 'numeric'],
  ])('declines %s when applicability is unresolved', (caller, name) => {
    expect(
      getRelationships(fixture(), 'CALLS').filter(
        (edge) => edge.source === caller && edge.target === name,
      ),
    ).toEqual([]);
  });

  it.each([
    'valueInitialized',
    'valueInitializedParens',
    'longValueInitialized',
    'shortValueInitialized',
    'unsignedValueInitialized',
    'unsignedParens',
  ])('refuses %s, where g++ and clang++ choose different overloads', (caller) => {
    const result = fixture();
    expect(
      getRelationships(result, 'CALLS').filter(
        (edge) => edge.source === caller && edge.target === 'address',
      ),
    ).toEqual([]);
    const line = source.split('\n').findIndex((row) => row.startsWith(`int ${caller}(`)) + 1;
    expect(line).toBeGreaterThan(0);
    expect(getResolutionOutcomes(result)).toContainEqual(
      expect.objectContaining({
        name: 'address',
        kind: 'suppressed',
        filePath: 'calls.cpp',
        range: expect.objectContaining({ startLine: line }),
      }),
    );
  });

  it.each([
    ['constructorOrFunction', 'compete'],
    ['competingConstructors', 'convertTwice'],
    ['deletedConversion', 'rejectedConversion'],
    ['onlyDeletedConversion', 'soleConversion'],
  ])('records a refusal for the rejected conversion in %s', (caller, name) => {
    const result = fixture();
    expect(
      getRelationships(result, 'CALLS').filter(
        (edge) => edge.source === caller && edge.target === name,
      ),
    ).toEqual([]);
    expect(getResolutionOutcomes(result)).toContainEqual(
      expect.objectContaining({ name, kind: 'suppressed', filePath: 'ambiguous.cpp' }),
    );
  });

  it.each([
    ['named', '&'],
    ['braced', '&&'],
    ['parens', '&&'],
  ])('anchors the zero-argument overload called by %s', (caller, qualifier) => {
    const result = fixture();
    const calls = getRelationships(result, 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === 'which',
    );
    expect(calls).toHaveLength(1);
    const row = result.graph.getNode(calls[0].rel.targetId)?.properties.startLine;
    expect(receivers.split('\n')[row ?? -1]?.trim()).toMatch(
      new RegExp(String.raw`which\(\) ${qualifier}(?:;| \{)`),
    );
  });

  it.each([
    ['customString', 'shadow', 'int shadow(...)'],
    ['ordinaryString', 'narrow', 'int narrow(std::string)'],
    ['narrowToWide', 'wide', 'int wide(...)'],
    ['wideToWide', 'wide', 'int wide(std::wstring)'],
  ])('checks the character type for %s', (caller, name, signature) => {
    const result = fixture();
    const calls = getRelationships(result, 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === name,
    );
    const row = stringTypes.split('\n').findIndex((line) => line.startsWith(signature));
    expect(row).toBeGreaterThanOrEqual(0);
    expect(
      calls.map((edge) => result.graph.getNode(edge.rel.targetId)?.properties.startLine),
    ).toEqual([row]);
  });

  it.each(['arrayOrPointer', 'badArrayOnly'])(
    'records the rejected literal binding in %s',
    (caller) => {
      const result = fixture();
      const name = `pick_${caller}`;
      expect(
        getRelationships(result, 'CALLS').filter(
          (edge) => edge.source === caller && edge.target === name,
        ),
      ).toEqual([]);
      expect(getResolutionOutcomes(result)).toContainEqual(
        expect.objectContaining({ name, kind: 'suppressed', filePath: 'string-array-errors.cpp' }),
      );
    },
  );

  it('records why a temporary cannot call a const volatile lvalue-qualified member', () => {
    const result = fixture();
    expect(
      getRelationships(result, 'CALLS').filter(
        (e) => e.source === 'callTemporary' && e.target === 'only',
      ),
    ).toEqual([]);
    expect(getResolutionOutcomes(result)).toContainEqual(
      expect.objectContaining({
        name: 'only',
        kind: 'suppressed',
        siteKind: 'call',
        filePath: 'rejected.cpp',
      }),
    );
  });
});

describe('named array reference binding', () => {
  const cases = [
    ['arrayAddsConst', 'int a[2]{}', ['const int (&)[2]', '...'], 1],
    ['arrayAddsVolatile', 'int a[2]{}', ['volatile int (&)[2]', '...'], 1],
    ['arrayAddsBoth', 'int a[2]{}', ['const volatile int (&)[2]', '...'], 1],
    ['arrayPreservesConst', 'const int a[2]{}', ['const int (&)[2]', '...'], 1],
    ['arrayDropsConst', 'const int a[2]{}', ['int (&)[2]', '...'], 2],
    ['arrayDropsVolatile', 'volatile int a[2]{}', ['const int (&)[2]', '...'], 2],
    ['arrayPrefersMutable', 'int a[2]{}', ['int (&)[2]', 'const int (&)[2]'], 1],
    ['arrayPrefersConst', 'const int a[2]{}', ['const int (&)[2]', 'const volatile int (&)[2]'], 1],
    ['arrayEqualQualifiers', 'int a[2]{}', ['const int (&)[2]', 'volatile int (&)[2]'], null],
    ['arrayWrongExtent', 'int a[2]{}', ['const int (&)[3]', '...'], 2],
    ['arrayUnknownExtent', 'int a[2]{}', ['const int (&)[]', '...'], 1],
    ['arrayDifferentType', 'int a[2]{}', ['const double (&)[2]', '...'], 2],
    ['arrayPointerContest', 'int a[2]{}', ['const int (&)[2]', 'const int*'], 1],
    ['arrayMutablePointer', 'int a[2]{}', ['const int (&)[2]', 'int*'], null],
    ['arrayRvalueOnly', 'int a[2]{}', ['const int (&&)[2]', '...'], 2],
    ['arrayVolatileOnly', 'int a[2]{}', ['volatile int (&)[2]'], 1],
    ['arrayCompareBounds', 'int a[2]{}', ['int (&)[2]', 'int (&)[]'], 1],
    ['arrayMultiDimension', 'int a[2][3]{}', ['const int (&)[2][3]', '...'], 1],
    ['arrayPointerElements', 'int x=0; int *a[2]{&x,&x}', ['int* const (&)[2]', '...'], 1],
    ['arrayQualifiedElements', 'int x=0; int* a[2]{&x,&x}', ['const int* (&)[2]', '...'], 2],
    ['arrayImplicitExtent', 'const char a[]="hi"', ['const char (&)[3]', '...'], 1],
    ['arrayWrongOnly', 'int a[2]{}', ['const int (&)[3]'], null],
    ['arrayOctalExtent', 'int a[02]{}', ['const int (&)[2]', '...'], 1],
    ['arrayPaddedOctal', `int a[${'0'.repeat(100)}10]{}`, ['const int (&)[8]', '...'], 1],
    ['arrayPaddedHex', 'int a[2]{}', [`const int (&)[0x${'0'.repeat(100)}2]`, '...'], 1],
    ['arrayOctalDifferent', 'int a[010]{}', ['const int (&)[10]', '...'], 2],
    ['arrayHexExtent', 'int a[0x2]{}', ['int (&)[2]', '...'], 1],
    ['arrayBinaryExtent', 'int a[0b10]{}', ['const int (&)[2]', '...'], 1],
    ['arraySuffixExtent', 'int a[2uL]{}', ['const int (&)[2]', '...'], 1],
    ['arraySeparatorExtent', "int a[1'0]{}", ['const int (&)[10]', '...'], 1],
  ] as const;
  const files = Object.fromEntries(
    cases.map(([site, declaration, forms]) => {
      const overloads = forms.map(
        (form, index) => `int pick_${site}(${form}) { return ${index + 1}; }`,
      );
      return [
        `${site}.cpp`,
        [...overloads, `int ${site}() { ${declaration}; return pick_${site}(a); }`].join('\n'),
      ];
    }),
  );
  const fixture = useFixture('cpp-named-array-reference', files, { skipGraphPhases: true });

  it.each(cases)(
    '%s follows the compiler for named arrays',
    (site, _declaration, _forms, winner) => {
      const result = fixture();
      const name = `pick_${site}`;
      const calls = getRelationships(result, 'CALLS').filter(
        (edge) => edge.source === site && edge.target === name,
      );
      const targetRows = calls.map(
        ({ rel }) => result.graph.getNode(rel.targetId)?.properties.startLine,
      );
      // Each overload occupies one row. The first overload returns 1 and starts at row 0.
      expect(targetRows).toEqual(winner === null ? [] : [winner - 1]);
      if (winner === null) {
        expect(getResolutionOutcomes(result)).toContainEqual(
          expect.objectContaining({ name, kind: 'suppressed', filePath: `${site}.cpp` }),
        );
      }
    },
  );
});
