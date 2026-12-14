import * as matrixApi from '../../../support/fixtures.js';
import {
  registerCollectionCases,
  type IndexCase,
} from '../../../../../test/helpers/collection-index-operands.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';
import { finalizeScopeModel } from '../../../../../dist/core/ingestion/finalize-orchestrator.js';
import { kotlinScopeResolver } from '../../../../../dist/core/ingestion/languages/kotlin/scope-resolver.js';
import { extractParsedFile } from '../../../../../dist/core/ingestion/scope-extractor-bridge.js';
import { foldReceiverChain } from '../../../../../dist/core/ingestion/scope-resolution/passes/compound-receiver.js';
import { buildWorkspaceResolutionIndex } from '../../../../../dist/core/ingestion/scope-resolution/workspace-index.js';
import { decodeReceiverChain } from '../../../../../dist/core/ingestion/utils/receiver-chain-codec.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import {
  loadParsedFilesForPaths,
  persistParsedFileChunk,
} from '../../../../../dist/storage/parsedfile-store.js';

const { it } = matrixApi;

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
      if (skip) throw new Error('Kotlin grammar unavailable');
      it(title, run);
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
