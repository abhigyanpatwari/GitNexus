import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';

const file = 'Keys.cpp';
const source = `#include <map>
#include <unordered_map>
#include <string>
struct User { int save() { return 7; } };
struct Base {};
struct Derived : Base {};
enum class Mode { first };
struct Extended { operator long double() const { return 1; } };
int wrongExtendedKey(std::map<int*, User> xs, Extended key) {return xs[key].save();}
struct SignedKey { operator signed int() const { return 0; } };
struct UnsignedKey { operator unsigned long() const { return 0; } };
struct WideKey { operator long long() const { return 0; } };
int wrongSignedKey(std::map<int*, User> xs, SignedKey k) { return xs[k].save(); }
int wrongUnsignedKey(std::map<int*, User> xs, UnsignedKey k) { return xs[k].save(); }
int wrongWideKey(std::map<int*, User> xs, WideKey k) { return xs[k].save(); }
int rightWideKey(std::map<long long, User> xs, WideKey k) { return xs[k].save(); }
struct ModeKey { operator Mode() const { return Mode::first; } };
struct Conversion { operator int*() const { return nullptr; } };
using Alias = int;
using Readonly = const int;
int wrongText(std::map<int*, User> xs) { return xs["bad"].save(); }
int wrongWide(std::map<const char*, User> xs) { return xs[L"wide"].save(); }
int wrongMutable(std::map<char*, User> xs) { return xs["text"].save(); }
int rightText(std::map<const char*, User> xs) { return xs["ok"].save(); }
int rightWide(std::map<const wchar_t*, User> xs) { return xs[L"ok"].save(); }
int rightRaw(std::map<const char16_t*, User> xs) { return xs[uR"(ok)"].save(); }
int wrongMixed(std::map<int*, User> xs, float* key) { return xs[key].save(); }
int wrongConstMixed(std::map<const int*, User> xs, float* key) { return xs[key].save(); }
int wrongTrailingMixed(std::map<int const*, User> xs, const float* key) { return xs[key].save(); }
int wrongVoid(std::map<int*, User> xs, void* key) { return xs[key].save(); }
int rightAlias(std::map<Alias*, User> xs, int* key) { return xs[key].save(); }
int rightAliasCV(std::map<Readonly*, User> xs, const int* key) { return xs[key].save(); }
int rightVoid(std::map<const void*, User> xs) { return xs["ok"].save(); }
int wrongCV(std::map<void*, User> xs) { return xs["bad"].save(); }
int wrongConst(std::map<int*, User> xs, const int* key) { return xs[key].save(); }
int rightQual(std::map<const int*, User> xs, int* key) { return xs[key].save(); }
int rightBase(std::map<Base*, User> xs, Derived* key) { return xs[key].save(); }
int rightNull(std::map<int*, User> xs) { return xs[nullptr].save(); }
int rightZero(std::map<int*, User> xs) { return xs[0x0ULL].save(); }
int wrongNonzero(std::map<int*, User> xs) { return xs[0xfU].save(); }
int wrongBool(std::map<int*, User> xs) { return xs[false].save(); }
int wrongVariable(std::map<int*, User> xs, int key) { return xs[key].save(); }
int wrongNullBool(std::map<bool, User> xs) { return xs[nullptr].save(); }
int rightPointerBool(std::map<bool, User> xs, int* key) { return xs[key].save(); }
int rightConversion(std::map<int*, User> xs, Conversion key) { return xs[key].save(); }
int rightString(std::map<std::string, User> xs) { return xs["text"].save(); }
int wrongStringNumber(std::map<std::string, User> xs) { return xs[-2].save(); }
int wrongParenthesizedNumber(std::map<std::string, User> xs) { return xs[-(2)].save(); }
int wrongUnaryZero(std::map<int*, User> xs) { return xs[+(0)].save(); }
int rightUnaryNumber(std::map<int, User> xs) { return xs[-(2)].save(); }
int wrongStringPointer(std::map<std::wstring, User> xs, int* key) { return xs[key].save(); }
int wrongStringWidth(std::map<std::u16string, User> xs) { return xs["text"].save(); }
int rightWideString(std::map<std::wstring, User> xs) { return xs[L"text"].save(); }
int rightStringZero(std::map<std::string, User> xs) { return xs[0].save(); }
int wrongClassPointer(std::map<Base*, User> xs) { return xs["bad"].save(); }
int wrongFundamentalPointer(std::map<int*, User> xs, Base* key) { return xs[key].save(); }
int wrongClassPointerCV(std::map<Base*, User> xs, const Derived* key) { return xs[key].save(); }
int wrongModeInteger(std::map<Mode, User> xs) { return xs[0].save(); }
int wrongModePointer(std::map<Mode, User> xs, int* key) { return xs[key].save(); }
int rightMode(std::map<Mode, User> xs) { return xs[Mode::first].save(); }
int rightModeConversion(std::map<Mode, User> xs, ModeKey key) { return xs[key].save(); }
int wrongNested(std::map<int, std::unordered_map<int*, User>> xs) { return xs[0]["bad"].save(); }
`;
const result = useFixture(
  'cpp-pointer-keys',
  { [file]: source },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('keeps the selected mapped method and records incompatible pointer key conversions', () => {
  const edges = getRelationships(result(), 'CALLS');
  const outcomes = result().resolutionOutcomes ?? [];
  for (const [index, line] of source.split('\n').entries()) {
    const row = /^int ((?:right|wrong)\w+)\(/.exec(line);
    if (!row) continue;
    const name = row[1];
    const accepted = name.startsWith('right');
    const targets = edges.filter((e) => e.source === name && e.target === 'save');
    expect(
      targets.map((e) => e.rel.targetId),
      name,
    ).toEqual(accepted ? ['Method:Keys.cpp:User.save#0'] : []);
    if (!accepted) {
      expect(
        outcomes.some(
          (o) =>
            o.kind === 'suppressed' &&
            o.reason === 'receiver-unresolved' &&
            o.siteKind === 'call' &&
            o.name === 'save' &&
            o.range.startLine === index + 1,
        ),
        name,
      ).toBe(true);
    }
  }
});
