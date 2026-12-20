import * as matrixApi from '../../../support/fixtures.js';
import {
  registerCollectionCases,
  type IndexCase,
} from '../../../../../test/helpers/collection-index-operands.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
import { finalizeScopeModel } from '../../../../../dist/core/ingestion/finalize-orchestrator.js';
import { cppScopeResolver } from '../../../../../dist/core/ingestion/languages/cpp/scope-resolver.js';
import { extractParsedFile } from '../../../../../dist/core/ingestion/scope-extractor-bridge.js';
import { foldReceiverChain } from '../../../../../dist/core/ingestion/scope-resolution/passes/compound-receiver.js';
import { buildWorkspaceResolutionIndex } from '../../../../../dist/core/ingestion/scope-resolution/workspace-index.js';
import { decodeReceiverChain } from '../../../../../dist/core/ingestion/utils/receiver-chain-codec.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import {
  loadParsedFilesForPaths,
  persistParsedFileChunk,
} from '../../../../../dist/storage/parsedfile-store.js';

const cases: readonly IndexCase[] = [
  {
    language: SupportedLanguages.CPlusPlus,
    file: 'Using.cpp',
    source: `#include <vector>
using std::vector;
struct User { int save(); };
struct Other { int save(); };
namespace decoy { template<class T> struct vector { Other operator[](int); }; }
int useStandard(vector<User> xs) { return xs[0].save(); }
`,
    calls: ['useStandard'],
    readMembers: ['save'],
    reads: { useStandard: ['User.save'] },
  },
  {
    language: SupportedLanguages.CPlusPlus,
    file: 'Shadow.cpp',
    owner: 'Address',
    source: `#include <vector>
struct User { int score; int save(); };
struct Address { int score; int save(); };
template<class T> struct vector { Address operator[](int); };
template<class T> struct array { private: Address operator[](int); };
template<class K, class V> struct map { K operator[](int); };
int shadow(vector<User> xs) { return xs[0].save(); }
int firstParameter(map<Address, User> xs) { return xs[0].save(); }
int read(vector<User> xs) { return xs[0].score; }
int standard(std::vector<User> xs) { return xs[0].score; }
int hidden(array<User> xs) { return xs[0].save(); }
int badKey(vector<User> xs) { return xs["key"].save(); }
int wrongConst(const vector<User>& xs) { return xs[0].save(); }
int computed(vector<User> xs, int i) { return xs[i + 1].save(); }
struct Offset { const char* operator+(int); };
int custom(vector<User> xs, Offset i) { return xs[i + 1].save(); }
int shadowed(vector<User> xs, int i) { { Offset i; return xs[i + 1].save(); } }
`,
    calls: ['shadow', 'firstParameter', 'computed'],
    readMembers: ['save', 'score'],
    reads: {
      shadow: ['Address.save'],
      firstParameter: ['Address.save'],
      read: ['Address.score'],
      standard: ['User.score'],
      hidden: [],
      badKey: [],
      wrongConst: [],
      computed: ['Address.save'],
      custom: [],
      shadowed: [],
    },
  },
  {
    language: SupportedLanguages.CPlusPlus,
    file: 'Main.cpp',
    source: `#include <cstddef>
#include <map>
#include <string>
#include <vector>
struct User { void save() {} };
struct Other { void save() {} };
struct Offset { operator int() { return 0; } };
template<class T> struct Bag { T &operator[](const char*); };
struct Row { std::vector<User> items; };
void bothAccepted(std::vector<Row> rows) { rows[0].items[0].save(); }
void wrongOuter(std::vector<Row> rows) { rows["bad"].items[0].save(); }
void wrongInner(std::vector<Row> rows) { rows[0].items["bad"].save(); }
void pointerInt(User *xs) { xs[0xfeed].save(); }
void pointerConv(User *xs, Offset i) { xs[i].save(); }
void pointerFloat(User *xs) { xs[1.2].save(); }
void pointerFloatVariable(User *xs, double d) { xs[d].save(); }
void pointerText(User *xs, const char* s) { xs[s].save(); }
void widePointer(User *xs, const wchar_t* key) { xs[key].save(); }
void utf8Pointer(User *xs, volatile char8_t* key) { xs[key].save(); }
void utf16Pointer(User *xs, char16_t const* key) { xs[key].save(); }
void utf32Pointer(User *xs, const char32_t* key) { xs[key].save(); }
void wideCharacter(User *xs, wchar_t key) { xs[key].save(); }
void typedNull(User *xs, std::nullptr_t key) { xs[key].save(); }
void vectorFloat(std::vector<User> xs) { xs[1.2].save(); }
void vectorString(std::vector<User> xs) { xs["bad"].save(); }
void mapString(std::map<std::string, User> xs) { xs["key"].save(); }
void mapNumber(std::map<int, User> xs) { xs["bad"].save(); }
void mapBoolean(std::map<bool, User> xs) { xs["key"].save(); }
void custom(Bag<User> xs) { xs["key"].save(); }
`,
    reads: { bothAccepted: ['Row.items', 'User.save'], wrongInner: ['Row.items'], wrongOuter: [] },
    calls: [
      'bothAccepted',
      'pointerInt',
      'pointerConv',
      'wideCharacter',
      'vectorFloat',
      'mapString',
      'mapBoolean',
      'custom',
    ],
  },
  {
    language: SupportedLanguages.CPlusPlus,
    file: 'Specialized.cpp',
    source: `#include <vector>
struct User { void save() {} };
struct Other { void save() {} };
template<> struct std::vector<User> { User& operator[](const char*); };
void specializedVector(std::vector<User> xs) { xs["key"].save(); }
void ordinaryVector(std::vector<Other> xs) { xs["key"].save(); }
namespace local {
namespace std { struct nullptr_t { operator int() const { return 0; } }; }
void shadowedNull(User* xs, std::nullptr_t key) { xs[key].save(); }
}
`,
    calls: ['specializedVector', 'shadowedNull'],
  },
  {
    language: SupportedLanguages.CPlusPlus,
    file: 'Partial.cpp',
    owner: 'Selected',
    source: `#include <vector>
struct Selected { void save() {} };
struct Other { void save() {} };
template<class T> struct Box {};
template<class A> struct std::vector<Selected, A> { Selected& operator[](const char*); };
template<class T> struct std::vector<Box<T>> { Box<T>& operator[](const char*); };
template<class T> struct std::vector<T*> { T*& operator[](const char*); };
void partialVector(std::vector<Selected> xs) { xs["key"].save(); }
void ordinaryPartial(std::vector<Other> xs) { xs["key"].save(); }
`,
    calls: ['partialVector'],
  },
  {
    language: SupportedLanguages.CPlusPlus,
    file: 'Reads.cpp',
    source: `struct User { int score = 73; int save() const { return score; } };
int directField(const User& user) { return user.score; }
int indexedField(User* xs) { return xs[0].score; }
auto methodValue() { return &User::save; }
int acceptedCall(User* xs) { return xs[0].save(); }
int rejectedCall(User* xs) { return xs["bad"].save(); }
int rejectedField(User* xs) { return xs["bad"].score; }
int rawMatrix(User (&xs)[2][2]) { return xs[0][0].save(); }
int rejectedRawMatrix(User (&xs)[2][2]) { return xs[0]["bad"].save(); }
int rejectedRawOuter(User (&xs)[2][2]) { return xs[1.2][0].save(); }
struct Lookup { User operator[](const char*) const { return {}; } };
int shadowedArray(User xs[2]) { { Lookup xs; return xs["valid"].save(); } }
#include <vector>
int nestedVector(std::vector<std::vector<User>> xs) { return xs[0][0].save(); }
int rejectedNestedVector(std::vector<std::vector<User>> xs) { return xs[0]["bad"].save(); }
`,
    // The inner Lookup accepts a string key even though the outer array does not.
    calls: ['acceptedCall', 'shadowedArray'],
    reads: {
      directField: ['User.score'],
      indexedField: ['User.score'],
      acceptedCall: ['User.save'],
      rejectedCall: [],
      rejectedField: [],
      rawMatrix: ['User.save'],
      rejectedRawMatrix: [],
      rejectedRawOuter: [],
      shadowedArray: ['User.save'],
      nestedVector: ['User.save'],
      rejectedNestedVector: [],
    },
  },
  {
    language: SupportedLanguages.CPlusPlus,
    file: 'Custom.cpp',
    source: `#include <vector>
struct User { int score = 73; int save() const { return score; } };
struct Declared { std::vector<User> items; };
struct ByName { User operator[](const char*) const { return {}; } };
struct Actual { ByName items; };
template<class T> struct Bag { Actual operator[](int) const { return {}; } };
template<> struct std::vector<Declared> { Actual operator[](int) const { return {}; } };
int customCall(Bag<Declared> xs) { return xs[0].items["key"].save(); }
int customRead(Bag<Declared> xs) { return xs[0].items["key"].score; }
int specializedCall(std::vector<Declared> xs) { return xs[0].items["key"].save(); }
int specializedRead(std::vector<Declared> xs) { return xs[0].items["key"].score; }
`,
    calls: ['customCall', 'specializedCall'],
    readMembers: ['score', 'save'],
    reads: {
      customCall: ['User.save'],
      customRead: ['User.score'],
      specializedCall: ['User.save'],
      specializedRead: ['User.score'],
    },
  },
];

const { it } = matrixApi;
registerCollectionCases(
  {
    ...matrixApi,
    register({ title, run, skip }) {
      if (skip) it.skipIf(true)(title, run);
      else it(title, run);
    },
  },
  cases,
  [
    {
      file: 'Shadow.cpp',
      resolver: cppScopeResolver,
      callers: ['shadow', 'firstParameter', 'hidden'],
      expected: ['Address', 'Address', undefined],
      withoutFacts: [undefined, undefined, undefined],
    },
    {
      file: 'Specialized.cpp',
      resolver: cppScopeResolver,
      callers: ['specializedVector', 'ordinaryVector'],
      expected: ['User', undefined],
      withoutFacts: [undefined, undefined],
    },
  ],
  {
    finalizeScopeModel,
    buildWorkspaceResolutionIndex,
    foldReceiverChain,
    decodeReceiverChain,
    extractParsedFile,
    persistParsedFileChunk,
    loadParsedFilesForPaths,
    isLanguageAvailable,
  },
);
