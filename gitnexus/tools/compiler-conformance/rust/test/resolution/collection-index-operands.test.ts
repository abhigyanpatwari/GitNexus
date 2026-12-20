import * as matrixApi from '../../../support/fixtures.js';
import {
  registerCollectionCases,
  type IndexCase,
} from '../../../../../test/helpers/collection-index-operands.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
import { finalizeScopeModel } from '../../../../../dist/core/ingestion/finalize-orchestrator.js';
import { rustScopeResolver } from '../../../../../dist/core/ingestion/languages/rust/scope-resolver.js';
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
    language: SupportedLanguages.Rust,
    file: 'Output.rs',
    owner: 'Address',
    source: `use std::ops::Index;
struct User { score: i32 }
impl User { fn save(&self) -> i32 { self.score } }
struct Address { score: i32 }
impl Address { fn save(&self) -> i32 { self.score } }
struct Vec<T>(T, Address);
impl<T> std::ops::Index<bool> for Vec<T> {
    type Output = [T];
    fn index(&self, _: bool) -> &Self::Output { std::slice::from_ref(&self.0) }
}
impl<T> std::ops::Index<usize> for Vec<T> {
    type Output = Address;
    fn index(&self, _: usize) -> &Self::Output { &self.1 }
}
struct HashMap<K, V>(K, V);
impl<A, B> Index<bool> for HashMap<A, B> {
    type Output = A;
    fn index(&self, _: bool) -> &A { &self.0 }
}
impl<A, B> Index<usize> for HashMap<A, B> {
    type Output = A;
    fn index(&self, _: usize) -> &A { &self.0 }
}
impl<A, B> Index<i32> for HashMap<A, B> {
    type Output = [B];
    fn index(&self, _: i32) -> &Self::Output { std::slice::from_ref(&self.1) }
}
fn shadow(xs: Vec<User>) -> i32 { xs[0].save() }
fn first_parameter(xs: HashMap<Address, User>) -> i32 { xs[true].save() }
fn exact_key(xs: HashMap<Address, User>) -> i32 { xs[0usize].save() }
fn inferred_key(xs: HashMap<Address, User>) -> i32 { xs[0].save() }
fn inside(xs: [Address; 1]) -> i32 { xs[0usize].score }
fn outside(xs: [Address; 1]) -> i32 { xs[1usize].score }
fn read(xs: &Vec<User>) -> i32 { xs[0].score }
fn standard(xs: std::vec::Vec<User>) -> i32 { xs[0].score }
fn wrong_key(xs: Vec<User>) -> i32 { xs[0u32].save() }
fn slice_result(xs: Vec<User>) -> i32 { xs[true].save() }
fn computed(xs: Vec<User>, i: usize) -> i32 { xs[i + 1].save() }
`,
    calls: ['shadow', 'first_parameter', 'exact_key'],
    readMembers: ['save', 'score'],
    reads: {
      shadow: ['Address.save'],
      first_parameter: ['Address.save'],
      exact_key: ['Address.save'],
      inferred_key: [],
      inside: ['Address.score'],
      outside: [],
      read: ['Address.score'],
      standard: ['User.score'],
      wrong_key: [],
      slice_result: [],
      computed: [],
    },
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
      file: 'Output.rs',
      resolver: rustScopeResolver,
      callers: ['shadow', 'first_parameter', 'exact_key', 'inferred_key', 'wrong_key'],
      expected: ['Address', 'Address', 'Address', undefined, undefined],
      withoutFacts: [undefined, undefined, undefined, undefined, undefined],
    },
    {
      file: 'Main.rs',
      resolver: rustScopeResolver,
      callers: ['signed', 'custom'],
      expected: [undefined, 'User'],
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
