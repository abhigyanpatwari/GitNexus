import {
  describe,
  expect,
  it,
  findDanglingEdges,
  getRelationships,
  useFixture,
} from '../../../support/fixtures.js';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('uses the inner class for qualified generic receivers on replay', async () => {
  await assertCachedCalls(
    {
      'Types.kt': `package conformance

class Shelf<T> {
    fun shelfKind() = "outer"

    inner class Book<U> {
        fun shelfKind() = "inner"
    }

    fun direct(book: Shelf<String>.Book<Int>) = book.shelfKind()
    fun optional(book: Shelf<String>.Book<Map<String, kotlin.Int>>?) = book?.shelfKind()
}
fun outside(book: Shelf<String>.Book<Int>) = book.shelfKind()
`,
    },
    [
      'Function:Types.kt:outside#1~Shelf -> Method:Types.kt:Book.shelfKind#0',
      'Method:Types.kt:Shelf.direct#1 -> Method:Types.kt:Book.shelfKind#0',
      'Method:Types.kt:Shelf.optional#1 -> Method:Types.kt:Book.shelfKind#0',
    ],
  );
}, 120_000);

it('distinguishes a nested constructor from a companion result on the same line', async () => {
  await assertCachedCalls(
    {
      'Types.kt': `package app
class Result { fun foo() = 1 }
class Outer {
    class Inner(val id: Int) {
        fun foo() = 2
        companion object {
            operator fun invoke(): Result = Result()
            operator fun invoke(text: String): Result = Result()
        }
    }
}`,
      'Use.kt': `package app
fun pair() = Outer.Inner().foo() + Outer.Inner(1).foo()
fun factory() = Outer.Inner().foo()
fun byText() = Outer.Inner("item").foo()
fun direct() = Outer.Inner(id = 3).foo()`,
    },
    [
      'Method:Types.kt:Inner.invoke#0 -> Class:Types.kt:Result',
      'Method:Types.kt:Inner.invoke#1 -> Class:Types.kt:Result',
      'Function:Use.kt:byText#0 -> Method:Types.kt:Result.foo#0',
      'Function:Use.kt:pair#0 -> Method:Types.kt:Result.foo#0',
      'Function:Use.kt:pair#0 -> Method:Types.kt:Inner.foo#0',
      'Function:Use.kt:factory#0 -> Method:Types.kt:Result.foo#0',
      'Function:Use.kt:direct#0 -> Method:Types.kt:Inner.foo#0',
    ],
  );
}, 120_000);

const CASES = [
  {
    language: 'Kotlin',
    file: 'K.kt',
    caller: 'use',
    member: 'foo',
    expectedOwner: 'app.B.Inner',
    content:
      'package app\n' +
      'class A { class Inner { fun foo(): Int = 1 } }\n' +
      'class B { class Inner { fun foo(): Int = 2 } }\n' +
      'fun use(): Int = B.Inner().foo()\n' +
      'class Result { fun foo(): Int = 3 }\n' +
      'class Provider { fun Inner(): Result = Result() }\n' +
      'fun shadow(B: Provider) = B.Inner().foo()\n',
  },
] as const;

for (const testCase of CASES) {
  describe(`${testCase.language}: calls into same-tail nested types (#4188)`, () => {
    const run = useFixture(`nested-call-${testCase.language.replace('#', 'sharp').toLowerCase()}`, {
      [testCase.file]: testCase.content,
    });

    it('emits no edge to a missing node', () => {
      expect(findDanglingEdges(run())).toEqual([]);
    });

    it('respects a parameter shadowing the outer class', () => {
      const targets = getRelationships(run(), 'CALLS')
        .filter((call) => call.source === 'shadow' && call.target === testCase.member)
        .map((call) => call.rel.targetId);
      expect(targets).toEqual(['Method:K.kt:Result.foo#0']);
    });

    it(`never resolves ${testCase.caller}() to the other nested type's ${testCase.member}`, () => {
      const targets = getRelationships(run(), 'CALLS')
        .filter((call) => call.source === testCase.caller && call.target === testCase.member)
        .map((call) => call.rel.targetId);
      expect(targets).toHaveLength(1);
      for (const target of targets) {
        expect(target).toContain(`:${testCase.expectedOwner}.${testCase.member}`);
      }
    });
  });
}

it('uses the result of a nested sealed companion on replay', async () => {
  await assertCachedCalls(
    {
      'Nested.kt': `package nested
class Result { fun save() = 1 }
class Outer {
    sealed class Token {
        companion object { operator fun invoke(text: String): Result = Result() }
    }
}
fun nested() = Outer.Token("go").save()`,
    },
    [
      'Function:Nested.kt:nested#0 -> Method:Nested.kt:Result.save#0',
      'Method:Nested.kt:Token.invoke#1 -> Class:Nested.kt:Result',
    ],
  );
}, 120_000);
