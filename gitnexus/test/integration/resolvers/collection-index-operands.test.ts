import { compareCodeUnits } from '../../../src/lib/utils.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ParsedFile } from 'gitnexus-shared';
import { describe, expect, it } from 'vitest';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';
import { finalizeScopeModel } from '../../../src/core/ingestion/finalize-orchestrator.js';
import { cppScopeResolver } from '../../../src/core/ingestion/languages/cpp/scope-resolver.js';
import { kotlinScopeResolver } from '../../../src/core/ingestion/languages/kotlin/scope-resolver.js';
import { pythonScopeResolver } from '../../../src/core/ingestion/languages/python/scope-resolver.js';
import { rustScopeResolver } from '../../../src/core/ingestion/languages/rust/scope-resolver.js';
import { extractParsedFile } from '../../../src/core/ingestion/scope-extractor-bridge.js';
import type { ScopeResolver } from '../../../src/core/ingestion/scope-resolution/contract/scope-resolver.js';
import { foldReceiverChain } from '../../../src/core/ingestion/scope-resolution/passes/compound-receiver.js';
import { buildWorkspaceResolutionIndex } from '../../../src/core/ingestion/scope-resolution/workspace-index.js';
import { decodeReceiverChain } from '../../../src/core/ingestion/utils/receiver-chain-codec.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import {
  loadParsedFilesForPaths,
  persistParsedFileChunk,
} from '../../../src/storage/parsedfile-store.js';
import { getRelationships, useFixture } from './helpers.js';

interface IndexCase {
  readonly language: SupportedLanguages;
  readonly file: string;
  readonly owner?: string;
  readonly source: string;
  readonly calls: readonly string[];
  readonly readMembers?: readonly string[];
  readonly reads?: Readonly<Record<string, readonly string[]>>;
}

const cases: readonly IndexCase[] = [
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
    language: SupportedLanguages.Kotlin,
    file: 'Main.kt',
    source: `class User { fun save() {} }
class Other { fun save() {} }
class Bag<T>(val x: T) { operator fun get(i: String): T = x }
class Row(val items: List<User>)
fun bothAccepted(rows: List<Row>) { rows[0].items[0].save() }
fun wrongOuter(rows: List<Row>) { rows["bad"].items[0].save() }
fun wrongInner(rows: List<Row>) { rows[0].items["bad"].save() }
fun listInt(xs: List<User>, i: Int) { xs[i + 1].save() }
fun listLong(xs: List<User>, i: Long) { xs[i].save() }
fun listRange(xs: List<User>) { xs[0..1].save() }
fun listFloat(xs: List<User>) { xs[1f].save() }
fun negativeLong(xs: List<User>) { xs[-1L].save() }
fun negativeFloat(xs: List<User>) { xs[-1.5f].save() }
fun listString(xs: List<User>) { xs["s"].save() }
fun mapBool(xs: Map<Boolean, User>) { xs[true]!!.save() }
fun mapFloat(xs: Map<Float, User>) { xs[1f]!!.save() }
fun mapWrong(xs: Map<String, User>) { xs[4]!!.save() }
fun mapNull(xs: Map<String, User>) { xs[null]!!.save() }
fun mutableMapNull(xs: MutableMap<String, User>) { xs[null]!!.save() }
fun nullableKeyMap(xs: Map<String?, User>) { xs[null]!!.save() }
fun signedKey(xs: Map<UInt,User>) { xs[-1]!!.save() }
fun unsuffixedKey(xs: Map<UInt,User>) { xs[1]!!.save() }
fun unsignedKey(xs: Map<UInt,User>) { xs[1u]!!.save() }
fun ulongKey(xs: Map<ULong,User>) { xs[1uL]!!.save() }
fun custom(xs: Bag<User>) { xs["s"].save() }
`,
    reads: { bothAccepted: ['Row.items'], wrongInner: ['Row.items'], wrongOuter: [] },
    calls: [
      'bothAccepted',
      'listInt',
      'mapBool',
      'mapFloat',
      'nullableKeyMap',
      'unsignedKey',
      'ulongKey',
      'custom',
    ],
  },
  {
    language: SupportedLanguages.Kotlin,
    file: 'Extensions.kt',
    source: `class User { fun save() {} }
class Other { fun save() {} }
operator fun <T> kotlin.Array<T>.get(k: Long): T = this[0]
class List<T>(val x: T) { operator fun get(k: String): T = x }
fun extension(xs: kotlin.Array<User>) { xs[1L].save() }
fun shadow(xs: List<User>) { xs["s"].save() }
`,
    calls: ['extension', 'shadow'],
  },
  {
    language: SupportedLanguages.Rust,
    file: 'Main.rs',
    source: `use std::collections::HashMap;
use std::ops::Index;
struct User;
impl User { fn save(&self) {} }
struct Other;
impl Other { fn save(&self) {} }
struct LocalKey;
impl Index<LocalKey> for Vec<User> {
    type Output = User;
    fn index(&self, _: LocalKey) -> &User { &self[0] }
}
struct Row { items: Vec<User> }
fn bothAccepted(rows: Vec<Row>) { rows[0].items[0].save(); }
fn wrongOuter(rows: Vec<Row>) { rows["bad"].items[0].save(); }
fn wrongInner(rows: Vec<Row>) { rows[0].items["bad"].save(); }
fn qualified_wrong(xs: std::collections::HashMap<String, User>) { xs[4].save(); }
fn number(xs: Vec<User>) { xs[0].save(); }
fn converted(xs: Vec<User>, i: u8) { xs[i as usize].save(); }
fn custom(xs: Vec<User>, i: LocalKey) { xs[i].save(); }
fn wrong(xs: Vec<User>, i: u32) { xs[i].save(); }
fn signed(xs: Vec<User>) { xs[0i32].save(); }
fn ref_vec(xs: Vec<User>, k: &usize) { xs[k].save(); }
fn ref_slice(xs: &[User], k: &usize) { xs[k].save(); }
fn ref_deque(xs: std::collections::VecDeque<User>, k: &usize) { xs[k].save(); }
fn borrow_vec(xs: Vec<User>, k: usize) { xs[&k].save(); }
fn deref_vec(xs: Vec<User>, k: &usize) { xs[*k].save(); }
fn negative(xs: Vec<User>) { xs[-1].save(); }
fn range(xs: Vec<User>) { xs[0..1].save(); }
fn string(xs: &[User]) { xs["bad"].save(); }
fn borrowed_key(xs: HashMap<u32, User>, i: &u32) { xs[i].save(); }
fn map_key(xs: HashMap<String, User>) { xs["s"].save(); }
fn map_value(xs: HashMap<String, User>) { xs[4].save(); }
`,
    reads: { bothAccepted: ['Row.items', 'User.save'], wrongInner: ['Row.items'], wrongOuter: [] },
    calls: [
      'bothAccepted',
      'number',
      'converted',
      'custom',
      'deref_vec',
      'borrowed_key',
      'map_key',
    ],
  },
  {
    language: SupportedLanguages.Rust,
    file: 'Slice.rs',
    owner: 'Save',
    source: `struct User;
trait Save { fn save(&self) {} }
impl Save for User {}
impl Save for [User] {}
struct Other; impl Other { fn save(&self) {} }
fn range_default(xs: Vec<User>) { xs[0..1].save(); }
fn single_default(xs: Vec<User>) { xs[0].save(); }
`,
    calls: ['range_default', 'single_default'],
  },
  {
    language: SupportedLanguages.Rust,
    file: 'Shadow.rs',
    source: `use std::ops::Index;
struct Vec<T>(T);
impl<T> Index<&str> for Vec<T> { type Output = T; fn index(&self, _: &str) -> &T { &self.0 } }
struct User;
impl User { fn save(&self) {} }
struct Other;
impl Other { fn save(&self) {} }
fn shadow(xs: Vec<User>) { xs["key"].save(); }
`,
    calls: ['shadow'],
  },
  {
    language: SupportedLanguages.Rust,
    file: 'Foreign.rs',
    source: `use foreign::Bag as HashMap;
struct User; impl User { fn save(&self) {} }
struct Other; impl Other { fn save(&self) {} }
fn foreign_map(xs: HashMap<String, User>) { xs[1u32].save(); }
`,
    calls: ['foreign_map'],
  },
  {
    language: SupportedLanguages.Rust,
    file: 'Module.rs',
    source: `mod std { pub mod vec { pub use foreign::Vec; } pub mod collections { pub use foreign::HashMap; } }
use std::collections::HashMap;
struct User; impl User { fn save(&self) {} }
struct Other; impl Other { fn save(&self) {} }
fn qualified_sequence(xs: std::vec::Vec<User>) { xs["valid"].save(); }
fn qualified_map(xs: std::collections::HashMap<String, User>) { xs[1u32].save(); }
fn import_from_shadow(xs: HashMap<String, User>) { xs[1u32].save(); }
`,
    calls: ['qualified_sequence', 'qualified_map', 'import_from_shadow'],
  },
  {
    language: SupportedLanguages.Rust,
    file: 'Glob.rs',
    source: `use foreign::*;
struct User; impl User { fn save(&self) {} }
struct Other; impl Other { fn save(&self) {} }
fn foreign_glob(xs: Vec<User>) { xs["key"].save(); }
`,
    calls: ['foreign_glob'],
  },
  {
    language: SupportedLanguages.Kotlin,
    file: 'Imported.kt',
    source: `import foreign.*
class User { fun save() {} }
class Other { fun save() {} }
fun importedExtension(xs: List<User>) { xs["valid"].save() }
`,
    calls: ['importedExtension'],
  },
  {
    language: SupportedLanguages.Kotlin,
    file: 'Qualified.kt',
    source: `class kotlin { class collections { class List<T>(val value: T) { operator fun get(s: String): T = value } } }
class User { fun save() {} }
class Other { fun save() {} }
fun qualifiedShadow(xs: kotlin.collections.List<User>) { xs["valid"].save() }
`,
    calls: ['qualifiedShadow'],
  },
  {
    language: SupportedLanguages.Kotlin,
    file: 'Member.kt',
    source: `class User { fun save() {} }
class Other { fun save() {} }
class Host {
    operator fun <T> List<T>.get(s: String): T = this[0]
    fun memberExtension(xs: List<User>) { xs["key"].save() }
}
`,
    calls: ['memberExtension'],
  },
  {
    language: SupportedLanguages.Python,
    file: 'Main.py',
    source: `class User:
    def save(self): pass
class Other:
    def save(self): pass
class Custom(list):
    def __getitem__(self, k): return User()
class Key:
    def __index__(self): return 0
class Row:
    items: list[User]
    def __init__(self): self.items=Custom()
def field():
    rows: list[Row] = [Row()]
    rows[0].items["key"].save()
def wrong_outer():
    rows: list[Row] = [Row()]
    rows["bad"].items[0].save()
def integer():
    xs: list[User] = [User()]
    xs[False].save()
def index_protocol():
    xs: list[User] = [User()]
    xs[Key()].save()
def string():
    xs: list[User] = [User()]
    xs["s"].save()
class IndexableText(str):
    def __index__(self): return 0
class Formatter:
    def __format__(self, spec): return IndexableText("index")
# CPython accepts this only when __format__ returns a str subclass with __index__.
# The written types establish a str result for the f-string.
def interpolated(key):
    xs: list[User] = [User()]
    return xs[f'{key}'].save()
def lambda_key():
    xs: list[User] = [User()]
    return xs[lambda: 0].save()
def paren_lambda():
    xs: tuple[User] = (User(),)
    return xs[(lambda: 0)].save()
def adjacent_string():
    xs: list[User] = [User()]
    return xs['a' 'b'].save()
def complex_literal():
    xs: list[User] = [User()]
    return xs[1j].save()
def comprehension():
    xs: list[User] = [User()]
    return xs[[i for i in ()]].save()
def direct_display():
    return [User(), User()][lambda: 0].save()
def prefixed(key):
    xs: list[User] = [User()]
    return xs[f'key={key}'].save()
def interpolated_literal():
    xs: list[User] = [User()]
    return xs[f'{0}'].save()
def interpolated_string_literal():
    xs: list[User] = [User()]
    return xs[f"{'x'}"].save()
def interpolated_string_literal_spec():
    xs: list[User] = [User()]
    return xs[f"{'x':>3}"].save()
def negative_float():
    xs: list[User] = [User()]
    xs[-1.5].save()
def slice_view():
    xs: list[User] = [User()]
    xs[:1].save()
def tuple_key():
    xs: list[User] = [User()]
    xs[0,].save()
def mapping():
    xs: dict[str, User] = {"s": User()}
    xs["s"].save()
def unhashable_list():
    xs: dict[str, User] = {"s": User()}
    return xs[[]].save()
def unhashable_comprehension():
    xs: dict[str, User] = {"s": User()}
    return xs[{i: i for i in ()}].save()
def unhashable_tuple():
    xs: dict[str, User] = {"s": User()}
    return xs["s", []].save()
def hashable_tuple():
    xs: dict[tuple, User] = {("s",): User()}
    return xs["s",].save()
def subclass(xs: list[User]):
    xs["s"].save()
`,
    reads: { field: ['Row.items'], wrong_outer: [] },
    calls: ['field', 'hashable_tuple', 'integer', 'index_protocol', 'mapping', 'subclass'],
  },
  {
    language: SupportedLanguages.Kotlin,
    file: 'Quoted.kt',
    source: `class User { fun save() {} }
fun accepted(values: List<User>, \`odd index\`: Int) { values[\`odd index\`].save() }
fun rejected(values: List<User>, \`odd index\`: String) { values[\`odd index\`].save() }
`,
    calls: ['accepted'],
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
    calls: ['acceptedCall'],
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
    language: SupportedLanguages.Kotlin,
    file: 'Reads.kt',
    source: `class User(val score: Int = 73) { fun save(): Int = score }
fun directField(user: User): Int = user.score
fun indexedField(xs: List<User>): Int = xs[0].score
fun methodValue(user: User): () -> Int = user::save
fun indexedMethod(xs: List<User>): () -> Int = xs[0]::save
fun acceptedCall(xs: List<User>): Int = xs[0].save()
fun rejectedCall(xs: List<User>): Int = xs["bad"].save()
fun rejectedField(xs: List<User>): Int = xs["bad"].score
fun rejectedMethod(xs: List<User>): () -> Int = xs["bad"]::save
fun nestedMethod(xs: List<List<User>>): () -> Int = xs[0][0]::save
fun rejectedNestedMethod(xs: List<List<User>>): () -> Int = xs[0]["bad"]::save
`,
    calls: ['acceptedCall', 'methodValue'],
    reads: {
      directField: ['User.score'],
      indexedField: ['User.score'],
      indexedMethod: ['User.save'],
      rejectedCall: [],
      rejectedField: [],
      rejectedMethod: [],
      nestedMethod: ['User.save'],
      rejectedNestedMethod: [],
    },
  },
  {
    language: SupportedLanguages.Rust,
    file: 'Reads.rs',
    source: `struct User { score: i32 }
impl User { fn save(&self) -> i32 { self.score } }
fn direct_field(user: &User) -> i32 { user.score }
fn indexed_field(xs: &[User]) -> i32 { xs[0].score }
fn method_value() -> fn(&User) -> i32 { User::save }
fn accepted_call(xs: &[User]) -> i32 { xs[0].save() }
fn rejected_call(xs: &[User]) -> i32 { xs["bad"].save() }
fn rejected_field(xs: &[User]) -> i32 { xs["bad"].score }
fn nested_vec(xs: Vec<Vec<User>>) -> i32 { xs[0][0].save() }
fn rejected_nested_vec(xs: Vec<Vec<User>>) -> i32 { xs[0]["bad"].save() }
`,
    calls: ['accepted_call'],
    reads: {
      direct_field: ['User.score'],
      indexed_field: ['User.score'],
      accepted_call: ['User.save'],
      rejected_call: [],
      rejected_field: [],
      nested_vec: ['User.save'],
      rejected_nested_vec: [],
    },
  },
  {
    language: SupportedLanguages.Python,
    file: 'Reads.py',
    source: `class User:
    score: int = 73
    def save(self): return self.score

class KeyedList(list):
    def __getitem__(self, key): return super().__getitem__(0)

def direct_field(user: User): return user.score
def indexed_field(xs: list[User]): return xs[0].score
def method_value(user: User): return user.save
def indexed_method(xs: list[User]): return xs[0].save
def accepted_call(xs: list[User]): return xs[0].save()
def rejected_call():
    xs: list[User] = [User()]
    return xs["bad"].save()
def rejected_field():
    xs: list[User] = [User()]
    return xs["bad"].score
def rejected_method():
    xs: list[User] = [User()]
    return xs["bad"].save
def open_call(xs: list[User]): return xs["bad"].save()
def open_method(xs: list[User]): return xs["bad"].save
def nested_field():
    xs: list[list[User]] = [[User()]]
    return xs[0][0].score
def rejected_nested_field():
    xs: list[list[User]] = [[User()]]
    return xs[0]["bad"].score
def nested_custom():
    xs: list[list[User]] = [KeyedList([User()])]
    return xs[0]["valid"].score
`,
    calls: ['accepted_call', 'open_call'],
    reads: {
      direct_field: ['User.score'],
      indexed_field: ['User.score'],
      method_value: ['User.save'],
      indexed_method: ['User.save'],
      open_method: ['User.save'],
      rejected_call: [],
      rejected_field: [],
      rejected_method: [],
      nested_field: ['User.score'],
      rejected_nested_field: [],
      nested_custom: ['User.score'],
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
  {
    language: SupportedLanguages.Kotlin,
    file: 'Custom.kt',
    source: `class User(val score: Int = 73) { fun save(): Int = score }
class Declared(val items: List<User>)
class ByName { operator fun get(key: String) = User() }
class Actual(val items: ByName = ByName())
class Bag<T> { operator fun get(index: Int) = Actual() }
fun customCall(xs: Bag<Declared>) = xs[0].items["key"].save()
fun customRead(xs: Bag<Declared>) = xs[0].items["key"].score
fun customReference(xs: Bag<Declared>) = xs[0].items["key"]::save
`,
    calls: ['customCall'],
    readMembers: ['score', 'save'],
    reads: {
      customRead: ['User.score'],
      customReference: ['User.save'],
    },
  },
  {
    language: SupportedLanguages.Kotlin,
    file: 'ExtensionReads.kt',
    source: `class User(val score: Int = 73) { fun save(): Int = score }
class Declared(val items: List<User>)
class ByName { operator fun get(key: String) = User() }
class Actual(val items: ByName = ByName())
class Bag<T>
operator fun <T> Bag<T>.get(index: Int) = Actual()
fun extensionCall(xs: Bag<Declared>) = xs[0].items["key"].save()
fun extensionRead(xs: Bag<Declared>) = xs[0].items["key"].score
fun extensionReference(xs: Bag<Declared>) = xs[0].items["key"]::save
`,
    calls: ['extensionCall'],
    readMembers: ['score', 'save'],
    reads: {
      extensionRead: ['User.score'],
      extensionReference: ['User.save'],
    },
  },
  {
    language: SupportedLanguages.Rust,
    file: 'Custom.rs',
    source: `use std::marker::PhantomData;
use std::ops::Index;
struct User { score: i32 }
impl User { fn save(&self) -> i32 { self.score } }
struct Declared { items: Vec<User> }
struct ByName(User);
impl Index<&str> for ByName { type Output = User; fn index(&self, _: &str) -> &User { &self.0 } }
struct Actual { items: ByName }
static ACTUAL: Actual = Actual {items: ByName(User{score:73})};
struct Bag<T>(PhantomData<T>);
impl<T> Index<usize> for Bag<T> {type Output = Actual; fn index(&self, _: usize) -> &Actual { &ACTUAL }}
struct LocalKey;
impl Index<LocalKey> for Vec<Declared> {type Output = Actual; fn index(&self, _: LocalKey) -> &Actual { &ACTUAL }}
fn make_key() -> LocalKey { LocalKey }
fn custom_call(xs: Bag<Declared>) -> i32 { xs[0].items["key"].save() }
fn custom_read(xs: Bag<Declared>) -> i32 { xs[0].items["key"].score }
fn local_key(xs: Vec<Declared>, key: LocalKey) -> i32 { xs[key].items["key"].save() }
fn unknown_key(xs: Vec<Declared>) -> i32 { xs[make_key()].items["key"].save() }
`,
    calls: ['custom_call', 'local_key', 'unknown_key'],
    readMembers: ['score', 'save'],
    reads: {
      custom_call: ['User.save'],
      custom_read: ['User.score'],
      local_key: ['User.save'],
      unknown_key: ['User.save'],
    },
  },
];

for (const fixture of cases) {
  describe.skipIf(!isLanguageAvailable(fixture.language))(
    `${fixture.file} subscript receivers`,
    () => {
      const result = useFixture(
        'collection-index-operands',
        { [fixture.file]: fixture.source },
        { workerPoolSize: 1, skipGraphPhases: true },
        120_000,
      );
      it('reaches the element method only for supported or indeterminate keys', () => {
        const edges = getRelationships(result(), 'CALLS').filter((edge) => edge.target === 'save');
        expect(
          edges
            .map((edge) => [edge.source, edge.rel.targetId])
            .sort((left, right) => compareCodeUnits(left.join(), right.join())),
        ).toEqual(
          fixture.calls
            .map((caller) => [
              caller,
              `${fixture.language === SupportedLanguages.Rust ? 'Function' : 'Method'}:${fixture.file}:${fixture.owner ?? 'User'}.save#0`,
            ])
            .sort((left, right) => compareCodeUnits(left.join(), right.join())),
        );
      });
      const reads = fixture.reads;
      if (reads) {
        it('preserves valid member reads and removes those beyond a rejected index', () => {
          const accesses = getRelationships(result(), 'ACCESSES').filter(
            (edge) => fixture.readMembers?.includes(edge.target) ?? true,
          );
          for (const [caller, expected] of Object.entries(reads)) {
            const targets = accesses
              .filter((edge) => edge.source === caller)
              .map((edge) => edge.rel.targetId.split(':').at(-1)?.split('#')[0])
              .sort(compareCodeUnits);
            expect(targets, caller).toEqual(expected);
          }
        });
      }
    },
  );
}

it('captures a rejected key for concrete sequence expressions, including a literal receiver', () => {
  const { source, file } = cases.find(({ file }) => file === 'Main.py');
  const parsed = extractParsedFile(pythonScopeResolver.languageProvider, source, file);
  const rejected = new Set(
    parsed.referenceSites
      .filter(
        (site) =>
          site.name === 'save' &&
          site.kind === 'call' &&
          decodeReceiverChain(site.receiverChain)?.steps.some(
            (step) => step.kind === 'index' && step.operand?.kind === 'rejected',
          ),
      )
      .map((site) => site.atRange.startLine),
  );
  for (const name of [
    'interpolated',
    'lambda_key',
    'paren_lambda',
    'adjacent_string',
    'complex_literal',
    'comprehension',
    'direct_display',
    'unhashable_list',
    'unhashable_comprehension',
    'unhashable_tuple',
  ]) {
    const range = parsed.localDefs.find((def) => def.qualifiedName === name)?.declarationRange;
    expect(
      [...rejected].some((line) => range && line >= range.startLine && line <= range.endLine),
      name,
    ).toBe(true);
  }
});

function foldedIndexOwners(file: ParsedFile, resolver: ScopeResolver, callers: readonly string[]) {
  resolver.applyCaptureSideChannel?.(file);
  resolver.populateOwners(file);
  const scopes = finalizeScopeModel([file]);
  resolver.populateNamespaceSiblings?.([file], scopes, { fileContents: new Map() });
  const workspace = buildWorkspaceResolutionIndex([file]);
  return callers.map((name) => {
    const range = file.localDefs.find((def) => def.qualifiedName === name)?.declarationRange;
    const site = file.referenceSites.find(
      (ref) =>
        ref.kind === 'call' &&
        ref.name === 'save' &&
        range &&
        ref.atRange.startLine >= range.startLine &&
        ref.atRange.endLine <= range.endLine,
    );
    if (!site) throw new Error(`Missing save call in ${file.filePath}:${name}`);
    if (!site.receiverChain) return undefined;
    const chain = decodeReceiverChain(site.receiverChain);
    return foldReceiverChain(chain, site.inScope, scopes, workspace, {
      elementTypeOf: resolver.elementTypeOf,
      lookupPosition: site.atRange,
    })?.qualifiedName;
  });
}

for (const row of [
  {
    file: 'Specialized.cpp',
    resolver: cppScopeResolver,
    callers: ['specializedVector', 'ordinaryVector'],
    expected: ['User', undefined],
    withoutFacts: [undefined, undefined],
  },
  {
    file: 'Main.kt',
    resolver: kotlinScopeResolver,
    callers: ['listString', 'custom'],
    expected: [undefined, 'User'],
    withoutFacts: ['User', 'User'],
  },
  {
    file: 'Main.rs',
    resolver: rustScopeResolver,
    callers: ['signed', 'custom'],
    expected: [undefined, 'User'],
  },
  {
    file: 'Main.py',
    resolver: pythonScopeResolver,
    callers: ['string', 'integer'],
    expected: [undefined, 'User'],
  },
]) {
  it.skipIf(!isLanguageAvailable(row.resolver.language))(
    `restores the index evidence for ${row.file} from parsed-file storage`,
    async () => {
      const fixture = cases.find(({ file }) => file === row.file);
      const resolver = row.resolver;
      const dir = await mkdtemp(path.join(tmpdir(), 'gitnexus-index-shard-'));
      try {
        const provider = resolver.languageProvider;
        const extracted = extractParsedFile(provider, fixture.source, row.file);
        const cold = {
          ...extracted,
          captureSideChannel: provider.collectCaptureSideChannel?.(row.file),
        };
        await persistParsedFileChunk(dir, 'index-operands', [cold]);
        expect(foldedIndexOwners(cold, resolver, row.callers)).toEqual(row.expected);

        const stored = await loadParsedFilesForPaths(dir, new Set([row.file]));
        const warm = stored.get(row.file);
        await resolver.loadResolutionConfig?.(dir);
        if (row.withoutFacts) {
          expect(
            foldedIndexOwners(
              { ...structuredClone(warm), captureSideChannel: undefined },
              resolver,
              row.callers,
            ),
          ).toEqual(row.withoutFacts);
        }
        expect(foldedIndexOwners(warm, resolver, row.callers)).toEqual(row.expected);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  );
}
