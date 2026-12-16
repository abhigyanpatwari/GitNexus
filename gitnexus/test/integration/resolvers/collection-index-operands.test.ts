import { matrixApi } from './helpers.js';
import {
  registerCollectionCases,
  type IndexCase,
} from '../../helpers/collection-index-operands.js';
import { expect, it } from 'vitest';
import { SupportedLanguages } from '../../../src/config/supported-languages.js';
import { finalizeScopeModel } from '../../../src/core/ingestion/finalize-orchestrator.js';
import { kotlinScopeResolver } from '../../../src/core/ingestion/languages/kotlin/scope-resolver.js';
import { pythonScopeResolver } from '../../../src/core/ingestion/languages/python/scope-resolver.js';
import { extractParsedFile } from '../../../src/core/ingestion/scope-extractor-bridge.js';
import { foldReceiverChain } from '../../../src/core/ingestion/scope-resolution/passes/compound-receiver.js';
import { buildWorkspaceResolutionIndex } from '../../../src/core/ingestion/scope-resolution/workspace-index.js';
import { decodeReceiverChain } from '../../../src/core/ingestion/utils/receiver-chain-codec.js';
import { isLanguageAvailable } from '../../../src/core/tree-sitter/parser-loader.js';
import {
  loadParsedFilesForPaths,
  persistParsedFileChunk,
} from '../../../src/storage/parsedfile-store.js';

const cases: readonly IndexCase[] = [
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
];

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
      file: 'Main.kt',
      resolver: kotlinScopeResolver,
      callers: ['listString', 'custom'],
      expected: [undefined, 'User'],
      withoutFacts: ['User', 'User'],
    },
    {
      file: 'Main.py',
      resolver: pythonScopeResolver,
      callers: ['string', 'integer'],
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
