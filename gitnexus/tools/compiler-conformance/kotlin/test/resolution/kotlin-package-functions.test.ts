import {
  describe,
  it,
  expect,
  useFixture,
  getRelationships,
  getResolutionOutcomes,
  beforeAll,
  afterAll,
  stubEnv,
  restoreEnv,
} from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('isolates custom folders when settings compute project paths', async () => {
  await assertCachedCalls(
    {
      'settings.gradle.kts': `rootProject.name="app"
val list = arrayOf(":feature", ":shared", ":app:src:other")
include(*list)`,
      'app/src/other/B.kt': `package custom
internal fun hidden() = 1
fun available() = 2`,
      'app/src/custom/A.kt': `package custom
fun remote() = hidden()
fun visible() = available()`,
      'feature/App.kt': `package api
fun app() = helper()
fun open() = exposed()`,
      'shared/Api.kt': `package api
internal fun helper() = 1
fun exposed() = 2
fun local() = helper()`,
    },
    [
      'Function:app/src/custom/A.kt:visible#0 -> Function:app/src/other/B.kt:available#0',
      'Function:feature/App.kt:open#0 -> Function:shared/Api.kt:exposed#0',
      'Function:shared/Api.kt:local#0 -> Function:shared/Api.kt:helper#0',
    ],
  );
}, 120_000);

it('matches named lambdas to extension parameters on replay', async () => {
  await assertCachedCalls(
    {
      'Api.kt': `package tasks
fun String.submit(task: (Int) -> Int, n: Int = 1) = 1
fun String.submit(task: (Int, Int) -> Int, n: Int = 1) = 2
fun String.only(task: (Int, Int) -> Int) = 3
fun String.one() = submit(task = { x -> x })`,
      'Use.kt': `package tasks
fun unary(s: String) = s.submit(task = { x -> x })
fun binary(s: String) = s.submit(n = 3, task = { a, b -> a + b })
fun implicit(s: String) = s.submit(task = { it })
fun sole(s: String) = s.only(task = { a, b -> a + b })
fun wrong(s: String) = s.submit(task = { a, b, c -> a + b + c })
fun tooFew(s: String) = s.only(task = { a -> a })
fun noLambda(s: String) = s.only(task = 2)`,
    },
    [
      'Function:Api.kt:one#0~receiver:String -> Function:Api.kt:submit#2~(Int) -> Int,Int~receiver:String',
      'Function:Use.kt:unary#1~String -> Function:Api.kt:submit#2~(Int) -> Int,Int~receiver:String',
      'Function:Use.kt:binary#1~String -> Function:Api.kt:submit#2~(Int, Int) -> Int,Int~receiver:String',
      'Function:Use.kt:implicit#1~String -> Function:Api.kt:submit#2~(Int) -> Int,Int~receiver:String',
      'Function:Use.kt:sole#1~String -> Function:Api.kt:only#1~(Int, Int) -> Int~receiver:String',
    ],
  );
}, 120_000);

it('binds named values to the matching extension only with an applicable receiver', async () => {
  await assertCachedCalls(
    {
      'Api.kt': `package sample
fun String.tag(text: String, count: Int = 1) = 1
fun String.tag(text: Long, count: Int = 1) = 2
fun String.label(prefix: Int = 0, text: String) = 3
`,
      'Use.kt': `package sample
fun named(s: String) = s.tag(text = "hi")
fun reversed(s: String, n: Long) = s.tag(count = 2, text = n)
fun afterDefault(s: String, t: String) = s.label(text = t)
fun mixed(s: String) = s.tag(1L, count = 2)
fun outside() = tag(text = "hi")
fun wrongReceiver(i: Int) = i.tag(text = "hi")
fun wrongValue(s: String) = s.tag(text = true)
fun wrongName(s: String) = s.tag(name = "hi")
fun missing(s: String) = s.tag(count = 2)
fun duplicate(s: String) = s.tag(text = "x", text = "y")
`,
    },
    [
      'Function:Use.kt:named#1~String -> Function:Api.kt:tag#2~String,Int~receiver:String',
      'Function:Use.kt:reversed#2~String,Long -> Function:Api.kt:tag#2~Long,Int~receiver:String',
      'Function:Use.kt:afterDefault#2~String,String -> Function:Api.kt:label#2~Int,String~receiver:String',
      'Function:Use.kt:mixed#1~String -> Function:Api.kt:tag#2~Long,Int~receiver:String',
    ],
  );
}, 120_000);

it('matches named arrays, vararg tails and trailing callbacks on replay', async () => {
  await assertCachedCalls(
    {
      'Api.kt': `package labels
fun pick(vararg xs: Int, label: String) = 1
fun pick(vararg xs: String, label: Int) = 2
fun exec(flag: Boolean = false, mode: String, done: (Int) -> Int) = 3
fun exec(flag: Boolean = false, mode: String, done: (Int, Int) -> Int) = 4`,
      'Use.kt': `package labels
fun empty() = pick(label = "ok")
fun namedSpread(xs: IntArray) = pick(xs = *xs, label = "ok")
fun namedArray(xs: IntArray) = pick(xs = xs, label = "ok")
fun repeated() = pick("a", "b", label = 2)
fun reverse(xs: IntArray) = pick(label = "x", xs = *xs)
fun unary() = exec(mode = "a") { x -> x }
fun binary() = exec(mode = "b") { a, b -> a + b }
fun mixed(xs: IntArray) = pick(xs = xs, "ok")
fun wrongArray(xs: IntArray) = pick(xs = xs, label = 2)
fun wrongNumber() = pick(xs = 1, label = "text")
fun wrongTail() = pick(1, label = 2)
fun wrongArity() = exec(mode = "x") { a, b, c -> a + b + c }
fun wrongSpread(xs: IntArray) = pick(xs = *xs, label = 1)
fun wrongLabel() = pick(no = 1)`,
    },
    [
      'Function:Use.kt:empty#0 -> Function:Api.kt:pick~Int,String',
      'Function:Use.kt:namedSpread#1~IntArray -> Function:Api.kt:pick~Int,String',
      'Function:Use.kt:namedArray#1~IntArray -> Function:Api.kt:pick~Int,String',
      'Function:Use.kt:repeated#0 -> Function:Api.kt:pick~String,Int',
      'Function:Use.kt:reverse#1~IntArray -> Function:Api.kt:pick~Int,String',
      'Function:Use.kt:unary#0 -> Function:Api.kt:exec#3~Boolean,String,(Int) -> Int',
      'Function:Use.kt:binary#0 -> Function:Api.kt:exec#3~Boolean,String,(Int, Int) -> Int',
      'Function:Use.kt:mixed#1~IntArray -> Function:Api.kt:pick~Int,String',
    ],
  );
}, 120_000);

it('checks enclosing conversions when the local overload has the wrong arity', async () => {
  await assertCachedCalls(
    {
      'Calls.kt': `package sample
fun pick(s: String) = 1
fun outer(): Int {
 fun pick() = 2
 return pick(1)
}
fun good(): Int {
 fun pick() = 2
 return pick("a")
}
fun number(x: Long) = 1
fun fromLiteral(): Int {
 fun number() = 2
 return number(1)
}
fun wrong(n: Int): Int {
 fun number() = 2
 return number(n)
}`,
    },
    [
      'Function:Calls.kt:fromLiteral#0 -> Function:Calls.kt:number#1~Long',
      'Function:Calls.kt:good#0 -> Function:Calls.kt:pick#1~String',
    ],
  );
}, 120_000);

it('allows Android variants to call main functions without seeing each other', async () => {
  await assertCachedCalls(
    {
      'app/src/main/kotlin/Common.kt': 'package fx\ninternal fun shared() = 1',
      'app/src/androidDebug/kotlin/Debug.kt': 'package fx\nfun debugBuild() = shared()',
      'app/src/androidRelease/kotlin/Release.kt':
        'package fx\nfun releaseBuild() = shared()\nfun invalid() = debugBuild()',
    },
    [
      'Function:app/src/androidDebug/kotlin/Debug.kt:debugBuild#0 -> Function:app/src/main/kotlin/Common.kt:shared#0',
      'Function:app/src/androidRelease/kotlin/Release.kt:releaseBuild#0 -> Function:app/src/main/kotlin/Common.kt:shared#0',
    ],
  );
}, 120_000);

describe('Kotlin package functions', () => {
  const result = useFixture('kotlin-package-functions', {
    'src/main/kotlin/api/Targets.kt': `package fx
fun helperOne() = 10
fun helperTwo() = 20
fun render(x: Int) = helperOne()
fun render(x: Int, y: Int) = helperTwo()
fun render(x: String) = 3
private fun hidden() = 4
fun String.stringOnly() = this
fun String.stringCaller() = stringOnly()
fun Int.wrongCaller() = stringOnly()
class Formatter {
    fun String.format() = helperOne()
    fun Int.format() = helperTwo()
}
class Nested {
    fun member() = 5
}
`,
    'src/main/kotlin/Use.kt': `package fx
fun runAll() = render(1) + render(1, 2) + render("ok")
fun inaccessible() { hidden(); member(); stringOnly(); testOnly(); elsewhere() }
fun shadowed(): Int {
    fun helperOne(): Int = 2
    return helperOne()
}
`,
    'src/main/kotlin/Other.kt': 'package other\nfun elsewhere() = 0\n',
    'src/test/kotlin/Test.kt': 'package fx\nfun testOnly() = 0\nfun check() = helperTwo()\n',
  });

  const targets = 'Function:src/main/kotlin/api/Targets.kt:';
  const caller = 'Function:src/main/kotlin/Use.kt:';

  function callsFrom(sourceId: string): string[] {
    const { graph } = result();
    expect(graph.getNode(sourceId)).toBeDefined();
    return Array.from(graph.iterRelationshipsByType('CALLS'))
      .filter((edge) => edge.sourceId === sourceId)
      .map((edge) => edge.targetId)
      .sort();
  }

  it('keeps each overload as a separate caller and target across files', () => {
    expect(callsFrom(caller + 'runAll#0')).toEqual([
      targets + 'render#1~Int',
      targets + 'render#1~String',
      targets + 'render#2~Int,Int',
    ]);
    expect(callsFrom(targets + 'render#1~Int')).toEqual([targets + 'helperOne#0']);
    expect(callsFrom(targets + 'render#2~Int,Int')).toEqual([targets + 'helperTwo#0']);
    expect(callsFrom(targets + 'render#1~String')).toEqual([]);
  });

  it('keeps private, receiver-only, test and unrelated declarations out of free lookup', () => {
    expect(callsFrom(caller + 'inaccessible#0')).toEqual([]);
    expect(callsFrom('Function:src/test/kotlin/Test.kt:check#0')).toEqual([
      targets + 'helperTwo#0',
    ]);
  });

  it('uses the implicit built-in receiver only for applicable extensions', () => {
    expect(callsFrom(targets + 'stringCaller#0~receiver:String')).toEqual([
      targets + 'stringOnly#0~receiver:String',
    ]);
    expect(callsFrom(targets + 'wrongCaller#0~receiver:Int')).toEqual([]);
  });

  it('keeps member extensions distinct even with zero value parameters', () => {
    const prefix = 'Method:src/main/kotlin/api/Targets.kt:Formatter.format#0~receiver:';
    expect(callsFrom(prefix + 'String')).toEqual([targets + 'helperOne#0']);
    expect(callsFrom(prefix + 'Int')).toEqual([targets + 'helperTwo#0']);
  });

  it('replays typed sibling overloads and private visibility from disk', async () => {
    await assertCachedCalls(
      {
        'Api.kt': `package api
internal fun hit(n: Int) = 1
fun hit(n: Long) = 2
private fun secret() = 3
fun String.slug() = this
`,
        'Use.kt': `package api
fun use(n: Int) { hit(n); hit(5L); secret() }
fun text() = "hello".slug()
fun invalid() { 5.slug(); slug() }
`,
      },
      [
        'Function:Use.kt:text#0 -> Function:Api.kt:slug#0~receiver:String',
        'Function:Use.kt:use#1~Int -> Function:Api.kt:hit#1~Int',
        'Function:Use.kt:use#1~Int -> Function:Api.kt:hit#1~Long',
      ],
    );
  }, 120_000);

  it('keeps a local declaration ahead of its package sibling', () => {
    expect(callsFrom(caller + 'shadowed#0')).toEqual([caller + 'shadowed.helperOne@4:4#0']);
  });
});

describe('Kotlin source roots and built-in extensions', () => {
  it('distinguishes a safe call on a nullable receiver across cache replay', async () => {
    await assertCachedCalls(
      {
        'Call.kt': `class Item
fun Any.tag() = 0
fun item(value: Item?) = value?.tag()
fun text(value: String?) = value?.tag()
fun invalidItem(value: Item?) = value.tag()
fun invalidText(value: String?) = value.tag()
`,
      },
      [
        'Function:Call.kt:item#1~Item -> Function:Call.kt:tag#0~receiver:Any',
        'Function:Call.kt:text#1~String -> Function:Call.kt:tag#0~receiver:Any',
      ],
    );
  }, 120_000);

  it('keeps a nested src package in the module across cache replay', async () => {
    await assertCachedCalls(
      {
        'mod/src/main/kotlin/src/Api.kt': 'package api\ninternal fun ready() = 1\n',
        'mod/src/main/kotlin/Use.kt': 'package api\nfun use() = ready()\n',
        'other/src/main/kotlin/Use.kt': 'package api\nfun foreign() = ready()\n',
      },
      [
        'Function:mod/src/main/kotlin/Use.kt:use#0 -> Function:mod/src/main/kotlin/src/Api.kt:ready#0',
      ],
    );
  }, 120_000);

  const result = useFixture('kotlin-any-extension', {
    'Api.kt': `package api
fun Any.tag() = 1
fun tag() = 2
fun Any.implicit() = tag()
fun explicit(value: Any) = value.tag()
fun plain() = tag()
fun literal() = "x".tag()
fun String.nested() = tag()
class Item
fun project(item: Item) = item.tag()
fun Any.specific() = 1
fun String.specific() = 2
fun precise() = "x".specific()
fun Any.other(input: Int) = input
fun String.other(input: String) = input
fun different() = "x".other(1)
`,
  });
  it('prefers an Any extension only when the call has a receiver', () => {
    expect(
      getRelationships(result(), 'CALLS')
        .map(({ rel }) => rel.sourceId + ' -> ' + rel.targetId)
        .sort(),
    ).toEqual([
      'Function:Api.kt:different#0 -> Function:Api.kt:other#1~Int~receiver:Any',
      'Function:Api.kt:explicit#1~Any -> Function:Api.kt:tag#0~receiver:Any',
      'Function:Api.kt:implicit#0~receiver:Any -> Function:Api.kt:tag#0~receiver:Any',
      'Function:Api.kt:literal#0 -> Function:Api.kt:tag#0~receiver:Any',
      'Function:Api.kt:nested#0~receiver:String -> Function:Api.kt:tag#0~receiver:Any',
      'Function:Api.kt:plain#0 -> Function:Api.kt:tag#0',
      'Function:Api.kt:precise#0 -> Function:Api.kt:specific#0~receiver:String',
      'Function:Api.kt:project#1~Item -> Function:Api.kt:tag#0~receiver:Any',
    ]);
  });
});

describe('Kotlin custom source directories', () => {
  const result = useFixture('kotlin-custom-layout', {
    'library/definitions/Api.kt': 'package fx\ninternal fun shared() = 1\n',
    'library/consumers/Use.kt': 'package fx\nfun use() = shared()\n',
    'other/consumers/Use.kt': 'package fx\nfun outside() = shared()\n',
    'src/modules/one/src/custom/Api.kt': 'package fx\ninternal fun confined() = 1\n',
    'src/modules/two/src/custom/Use.kt': 'package fx\nfun foreign() = confined()\n',
  });

  it('does not turn every source directory into a separate module', () => {
    expect(getRelationships(result(), 'CALLS').map(({ rel }) => rel.targetId)).toEqual([
      'Function:library/definitions/Api.kt:shared#0',
    ]);
  });
});

describe('Kotlin package-star call priority', () => {
  it('checks positional arity on a local function and keeps an unshadowed star on replay', async () => {
    await assertCachedCalls(
      {
        'Call.kt': `package app
import makers.*
fun pick(a: Int, b: Int) = a + b
fun outer(): Int {
  fun pick(a: Int) = a
  return pick(1, 2)
}
fun rejected() {
  fun only(n: Int) = n
  only(1, 2)
}
fun fromStar() = remote(4)
`,
        'Factories.kt': 'package makers\nfun remote(n: Int) = n\n',
      },
      [
        'Function:Call.kt:outer#0 -> Function:Call.kt:pick#2~Int,Int',
        'Function:Call.kt:fromStar#0 -> Function:Factories.kt:remote#1~Int',
      ],
    );
  }, 120_000);

  it('uses stars only after the nearer functions reject the call, including on replay', async () => {
    await assertCachedCalls(
      {
        'Call.kt': `package app
import makers.*
import rivals.*
fun choose() = 0
fun local() = choose()
fun imported() = choose(1)
fun block() {
  fun choose(a: Int, b: Int) = a + b
  choose(1)
}
fun preferPackage() = sibling(1)
fun fromStar() = sibling()
fun conflict() = tied(1)
fun tied() = 0
`,
        'Same.kt': 'package app\nfun sibling(value: Int) = value\n',
        'Factories.kt': `package makers
fun choose() = 1
fun choose(value: Int) = value
fun sibling() = 0
fun sibling(value: Int) = value
fun tied(value: Int) = value
`,
        'Rivals.kt': 'package rivals\nfun tied(value: Int) = value\n',
      },
      [
        'Function:Call.kt:local#0 -> Function:Call.kt:choose#0',
        'Function:Call.kt:imported#0 -> Function:Factories.kt:choose#1~Int',
        'Function:Call.kt:block#0 -> Function:Factories.kt:choose#1~Int',
        'Function:Call.kt:preferPackage#0 -> Function:Same.kt:sibling#1~Int',
        'Function:Call.kt:fromStar#0 -> Function:Factories.kt:sibling#0',
      ],
    );
  }, 120_000);
});

describe('Kotlin package stars beside local extensions', () => {
  const result = useFixture('kotlin-extension-star', {
    'Factories.kt': `package factories
fun greet() = 1
fun greet(n: Int) = n
fun String.onlyExtension() = 2
`,
    'Call.kt': `package app
import factories.*
fun String.greet() = 3
fun plain() = greet()
fun overloaded() = greet(1)
fun qualified() = "a".greet()
fun String.pick() = greet()
fun invalid() = onlyExtension()
`,
  });

  it('uses the star only for free calls and keeps explicit and implicit receivers', () => {
    expect(
      getRelationships(result(), 'CALLS')
        .map(({ rel }) => rel.sourceId + ' -> ' + rel.targetId)
        .sort(),
    ).toEqual([
      'Function:Call.kt:overloaded#0 -> Function:Factories.kt:greet#1~Int',
      'Function:Call.kt:pick#0~receiver:String -> Function:Call.kt:greet#0~receiver:String',
      'Function:Call.kt:plain#0 -> Function:Factories.kt:greet#0',
      'Function:Call.kt:qualified#0 -> Function:Call.kt:greet#0~receiver:String',
    ]);
  });
});

describe('Kotlin extension imports from a package star', () => {
  const result = useFixture('kotlin-extension-imports', {
    'Api.kt': `package api
class Item
fun Item.custom() = 12
fun Item.both() = 11
fun both(value: Int) = 1`,
    'Use.kt': `package client
import api.*
fun qualified(i: Item) = i.custom()
fun mixed(i: Item) = i.both()
fun free() = both(1)
fun Item.implicit() = custom()`,
    'Bad.kt': `package client
import api.*
fun missing() = custom()
fun bad() = both()`,
  });

  it('excludes star-imported extensions from free calls and preserves receiver calls', () => {
    expect(
      getRelationships(result(), 'CALLS')
        .map(({ rel }) => rel.sourceId + ' -> ' + rel.targetId)
        .sort(),
    ).toEqual([
      'Function:Use.kt:free#0 -> Function:Api.kt:both#1~Int',
      'Function:Use.kt:implicit#0~receiver:Item -> Function:Api.kt:custom#0~receiver:Item',
      'Function:Use.kt:mixed#1~Item -> Function:Api.kt:both#0~receiver:Item',
      'Function:Use.kt:qualified#1~Item -> Function:Api.kt:custom#0~receiver:Item',
    ]);
    const failures = getResolutionOutcomes(result()).filter(
      (o) =>
        o.filePath === 'Bad.kt' && o.kind === 'suppressed' && o.reason === 'overload-inapplicable',
    );
    expect(failures.map((o) => o.name)).toEqual(['both']);
  });
});

describe('Kotlin files at the project root', () => {
  it('honors literal settings includes without splitting plain source folders on replay', async () => {
    await assertCachedCalls(
      {
        'settings.gradle.kts': `rootProject.name = "example"
// include(":plain")
val sample = "include(\\"plain\\")"
include(
    ":nested",
    "libs:storage-core",
)
`,
        'Root.kt': `package api
internal fun rootOnly() = 1
fun crossProject() = nestedOnly()
fun sameProject() = shared()
fun fromStorage() = stored()
fun callPublic() = exported()
`,
        'plain/Helper.kt': 'package api\ninternal fun shared() = rootOnly()\n',
        'other/Peer.kt': 'package api\nfun peer() = shared()\nfun blocked() = nestedOnly()\n',
        'nested/Library.kt': `package api
internal fun nestedOnly() = 2
fun exported() = 3
fun otherProject() = rootOnly()
`,
        'libs/storage-core/Store.kt': 'package api\ninternal fun stored() = rootOnly()\n',
        'libs/storage-core/Use.kt': 'package api\nfun store() = stored()\n',
        'nested/Inside.kt': 'package api\nfun inside() = nestedOnly()\n',
        'Stars.kt': 'package consumer\nimport api.*\nfun hidden() = nestedOnly()\n',
      },
      [
        'Function:Root.kt:sameProject#0 -> Function:plain/Helper.kt:shared#0',
        'Function:plain/Helper.kt:shared#0 -> Function:Root.kt:rootOnly#0',
        'Function:other/Peer.kt:peer#0 -> Function:plain/Helper.kt:shared#0',
        'Function:Root.kt:callPublic#0 -> Function:nested/Library.kt:exported#0',
        'Function:nested/Inside.kt:inside#0 -> Function:nested/Library.kt:nestedOnly#0',
        'Function:libs/storage-core/Use.kt:store#0 -> Function:libs/storage-core/Store.kt:stored#0',
      ],
    );
  }, 120_000);

  it('respects a nested build for same-package and star-imported internal functions', async () => {
    await assertCachedCalls(
      {
        'Root.kt': `package api
internal fun rootOnly() = 1
fun crossProject() = nestedOnly()
fun sameProject() = shared()
fun callPublic() = exported()
`,
        'plain/Helper.kt': 'package api\ninternal fun shared() = rootOnly()\n',
        'nested/build.gradle.kts': 'plugins { kotlin("jvm") }\n',
        'nested/Library.kt': `package api
internal fun nestedOnly() = 2
fun exported() = 3
fun otherProject() = rootOnly()
`,
        'nested/Sibling.kt': 'package api\nfun inside() = nestedOnly()\n',
        'Stars.kt': `package consumer
import api.*
fun hidden() = nestedOnly()
fun available() = exported()
`,
      },
      [
        'Function:Root.kt:sameProject#0 -> Function:plain/Helper.kt:shared#0',
        'Function:plain/Helper.kt:shared#0 -> Function:Root.kt:rootOnly#0',
        'Function:Root.kt:callPublic#0 -> Function:nested/Library.kt:exported#0',
        'Function:nested/Sibling.kt:inside#0 -> Function:nested/Library.kt:nestedOnly#0',
        'Function:Stars.kt:available#0 -> Function:nested/Library.kt:exported#0',
      ],
    );
  }, 120_000);

  const result = useFixture('kotlin-root-layout', {
    'Foo.kt': 'package fx\ninternal fun top() = 1\nfun fromRoot() = nested()\n',
    'nested/Caller.kt': 'package fx\ninternal fun nested() = 2\nfun fromNested() = top()\n',
  });

  it('keeps internal functions visible in both directions in a custom project', () => {
    expect(
      getRelationships(result(), 'CALLS')
        .map(({ rel }) => rel.targetId)
        .sort(),
    ).toEqual(['Function:Foo.kt:top#0', 'Function:nested/Caller.kt:nested#0']);
  });
});

describe('Kotlin module and import boundaries', () => {
  const result = useFixture('kotlin-package-boundaries', {
    'modA/src/main/kotlin/Targets.kt': `package api
fun openHelper() = 1
internal fun internalHelper() = 1
private fun privateHelper() = 1
fun choose(v: String) = 1
fun same(v: Int) = 1
class Some
`,
    'modA/src/main/kotlin/nested/Other.kt': `package api
fun other() { openHelper(); internalHelper(); privateHelper() }
fun same(v: Int) = 2
`,
    'modB/src/main/kotlin/Client.kt': `package api
import other.choose
fun foreign() { openHelper(); internalHelper(); privateHelper() }
fun explicit() = choose("a")
fun conflict() = same(1)
`,
    'modB/src/main/kotlin/O.kt': 'package other\nfun choose(v: String) = 42\n',
  });
  it('scopes internal functions to their module, honors explicit imports and refuses ties', () => {
    expect(
      getRelationships(result(), 'CALLS')
        .map(({ rel }) => rel.sourceId + ' -> ' + rel.targetId)
        .sort(),
    ).toEqual([
      'Function:modA/src/main/kotlin/nested/Other.kt:other#0 -> Function:modA/src/main/kotlin/Targets.kt:internalHelper#0',
      'Function:modA/src/main/kotlin/nested/Other.kt:other#0 -> Function:modA/src/main/kotlin/Targets.kt:openHelper#0',
      'Function:modB/src/main/kotlin/Client.kt:explicit#0 -> Function:modB/src/main/kotlin/O.kt:choose#1~String',
      'Function:modB/src/main/kotlin/Client.kt:foreign#0 -> Function:modA/src/main/kotlin/Targets.kt:openHelper#0',
    ]);
  });
});

for (const limit of ['1', '2', '3', '0']) {
  describe('Kotlin package injection limit ' + limit, () => {
    beforeAll(() => stubEnv('GITNEXUS_MAX_INJECTED_SIBLINGS', limit));
    afterAll(restoreEnv);
    const result = useFixture('kotlin-package-budget', {
      'Targets.kt': 'package api\nclass Type\nfun choose(v: Int) = 1\nfun choose(v: Long) = 2\n',
      'Client.kt': 'package api\nfun call()=choose(5)\n',
    });
    it('budgets functions separately from types without splitting an overload set', () => {
      expect(getRelationships(result(), 'CALLS').map(({ rel }) => rel.targetId)).toEqual(
        limit === '1' ? [] : ['Function:Targets.kt:choose#1~Int'],
      );
    });
  });
}

it('selects a member extension only inside its dispatch receiver on replay', async () => {
  await assertCachedCalls(
    {
      'Use.kt': `package member
class Card
class Host {
    fun Card.render() = 1
    fun String.render() = 2
    fun direct(c: Card) = c.render()
    fun builtIn(s: String) = s.render()
    fun Card.inner() = render()
    fun own() = 3
    fun normal() = own()
    fun invalid() = render()
}
fun outside(c: Card) = c.render()
fun fake(h: Host) = h.render()
fun valid(h: Host) = h.own()`,
    },
    [
      'Function:Use.kt:valid#1~Host -> Method:Use.kt:Host.own#0',
      'Method:Use.kt:Host.builtIn#1 -> Method:Use.kt:Host.render#0~receiver:String',
      'Method:Use.kt:Host.direct#1 -> Method:Use.kt:Host.render#0~receiver:Card',
      'Method:Use.kt:Host.inner#0~receiver:Card -> Method:Use.kt:Host.render#0~receiver:Card',
      'Method:Use.kt:Host.normal#0 -> Method:Use.kt:Host.own#0',
    ],
  );
}, 120_000);

it('keeps nullable and where bounds on projected elements and reads projected map views', async () => {
  await assertCachedCalls(
    {
      'Use.kt': `package starbound
open class Mark { fun run() = 1 }
class Bound<T : Mark> : Iterable<T?> { override fun iterator(): Iterator<T?> = TODO() }
class Constrained<T> : Iterable<T> where T : Mark { override fun iterator(): Iterator<T> = TODO() }
fun Any?.read() = 1
fun Any.bad() = 2
fun Mark?.special() = 3
fun bound(xs: Bound<*>) { for (v in xs) { v?.run(); v.special() } }
fun constrained(xs: Constrained<*>) { for (v in xs) { v.run(); v.special() } }
fun keys(xs: Map<*, *>) { for (v in xs.keys) v.read() }
fun vals(xs: Map<*, *>) { for (v in xs.values) v.read() }
fun invalid(xs: Bound<*>) { for (v in xs) v.bad() }`,
    },
    [
      'Function:Use.kt:bound#1~Bound -> Function:Use.kt:special#0~receiver:Mark?',
      'Function:Use.kt:bound#1~Bound -> Method:Use.kt:Mark.run#0',
      'Function:Use.kt:constrained#1~Constrained -> Function:Use.kt:special#0~receiver:Mark?',
      'Function:Use.kt:constrained#1~Constrained -> Method:Use.kt:Mark.run#0',
      'Function:Use.kt:keys#1~Map -> Function:Use.kt:read#0~receiver:Any?',
      'Function:Use.kt:vals#1~Map -> Function:Use.kt:read#0~receiver:Any?',
    ],
  );
}, 120_000);
