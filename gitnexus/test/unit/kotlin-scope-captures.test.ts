import { describe, expect, it } from 'vitest';
import type { ParsedFile } from 'gitnexus-shared';
import {
  applyKotlinCaptureSideChannel,
  collectKotlinCaptureSideChannel,
} from '../../src/core/ingestion/languages/kotlin/capture-side-channel.js';
import { emitKotlinScopeCaptures } from '../../src/core/ingestion/languages/kotlin/captures.js';
import { interpretKotlinTypeBinding } from '../../src/core/ingestion/languages/kotlin/interpret.js';
import { kotlinNominalType } from '../../src/core/ingestion/languages/kotlin/nullable-heritage.js';

function captureTexts(source: string): Array<Record<string, string>> {
  return emitKotlinScopeCaptures(source, 'fixture.kt').map((match) =>
    Object.fromEntries(Object.entries(match).map(([tag, capture]) => [tag, capture.text])),
  );
}

describe('Kotlin scope captures', () => {
  it('uses an explicit function type to constrain a free callable reference', () => {
    const captures = captureTexts('fun use() { val callback: () -> String = ::encode }');
    const reference = captures.find((match) => match['@reference.call.free'] === '::encode');
    expect(reference?.['@reference.arity']).toBe('0');
  });

  it('does not treat the receiver parameter of an unbound reference as method arity', () => {
    const captures = captureTexts('fun use() { val callback: (Worker) -> Unit = Worker::run }');
    const reference = captures.find((match) => match['@reference.call.member'] === 'Worker::run');
    expect(reference).toBeDefined();
    expect(reference?.['@reference.arity']).toBeUndefined();
  });

  it('does not infer a free callable arity from an extension function type', () => {
    const captures = captureTexts('fun use() { val callback: Worker.() -> Unit = ::run }');
    const reference = captures.find((match) => match['@reference.call.free'] === '::run');
    expect(reference).toBeDefined();
    expect(reference?.['@reference.arity']).toBeUndefined();
  });

  it('reads assignment receiver prefixes and writes only the terminal property', () => {
    const captures = captureTexts(
      'fun update(session: Session, badge: String) { session.account.profile.badge = badge }',
    );
    const members = captures.filter(
      (match) =>
        match['@reference.read.member'] !== undefined ||
        match['@reference.write.member'] !== undefined,
    );
    expect(
      members.map((match) => ({
        kind: match['@reference.write.member'] === undefined ? 'read' : 'write',
        name: match['@reference.name'],
        receiver: match['@reference.receiver'],
      })),
    ).toEqual([
      { kind: 'read', name: 'account', receiver: 'session' },
      { kind: 'read', name: 'profile', receiver: 'session.account' },
      { kind: 'write', name: 'badge', receiver: 'session.account.profile' },
    ]);
  });

  it('emits required arity equal to total arity when no parameters have defaults', () => {
    const captures = captureTexts(`
      fun greet(name: String, greeting: String) {}
    `);
    const declaration = captures.find((match) => match['@declaration.function'] !== undefined);

    expect(declaration?.['@declaration.parameter-count']).toBe('2');
    expect(declaration?.['@declaration.required-parameter-count']).toBe('2');
  });

  it('emits required arity excluding default parameters', () => {
    const captures = captureTexts(`
      fun greet(name: String, greeting: String = "Hello", punctuation: String = "!") {}
    `);
    const declaration = captures.find((match) => match['@declaration.function'] !== undefined);

    expect(declaration?.['@declaration.parameter-count']).toBe('3');
    expect(declaration?.['@declaration.required-parameter-count']).toBe('1');
  });

  it('marks only the private top-level overload as file-local', () => {
    const captures = captureTexts(`
      private fun pick(x: String) = 1
      internal fun pick(x: Int) = 2
      public fun pick(x: Any) = 3
    `);
    const overloads = captures.filter((match) => match['@declaration.name'] === 'pick');
    expect(overloads.map((match) => match['@declaration.is-exported'] === 'false')).toEqual([
      true,
      false,
      false,
    ]);
  });

  it('captures positional types at each call, including numeric suffixes and shadowing', () => {
    const captures = captureTexts(`
      fun use(value: String) {
        record(value, 1, 2L, 3.5, 4.5F)
        val value: Long = 2L
        record(value)
      }
    `);
    const calls = captures.filter((match) => match['@reference.call.free'] !== undefined);
    expect(calls.map((match) => match['@reference.parameter-types'])).toEqual([
      '["String","Int","Long","Double","Float"]',
      '["Long"]',
    ]);
  });

  it('counts trailing lambda call suffixes as call arguments', () => {
    const captures = captureTexts(`
      fun run(items: List<String>) {
        items.forEach { println(it) }
      }
    `);

    const forEach = captures.find(
      (match) =>
        match['@reference.call.member'] === 'items.forEach { println(it) }' &&
        match['@reference.name'] === 'forEach',
    );

    expect(forEach?.['@reference.arity']).toBe('1');
  });

  it('does not synthesize extension free-call fallback for chained regular member calls', () => {
    const captures = captureTexts(`
      class Service {
        fun current(): Service = this
        fun save() {}
      }

      fun run(service: Service) {
        service.current().save()
      }
    `);

    const syntheticSaveFreeCalls = captures.filter(
      (match) =>
        match['@reference.call.free'] === 'service.current().save()' &&
        match['@reference.name'] === 'save',
    );

    expect(syntheticSaveFreeCalls).toHaveLength(0);
  });

  it('captures a literal extension call once, with its actual receiver', () => {
    const captures = captureTexts(`
      fun String.slug(): String = this

      fun run() {
        "hello".slug()
      }
    `);

    const calls = captures.filter((match) => match['@reference.name'] === 'slug');
    expect(calls).toEqual([
      expect.objectContaining({
        '@reference.call.member': '"hello".slug()',
        '@reference.receiver': '"hello"',
      }),
    ]);
  });

  it('discards previous package and literal types when replay has no capture data', () => {
    const filePath = 'replay.kt';
    emitKotlinScopeCaptures('package fx\nfun run() = "sample".slug()', filePath);
    const captured = collectKotlinCaptureSideChannel(filePath);
    expect(Object.values(captured?.packageFunctions ?? {})).toEqual(['public']);
    expect(Object.values(captured?.literalReceivers ?? {})).toEqual(['String']);

    applyKotlinCaptureSideChannel({ filePath } as ParsedFile);
    const replay = collectKotlinCaptureSideChannel(filePath);
    expect(replay?.packageFunctions).toBeUndefined();
    expect(replay?.literalReceivers).toBeUndefined();
  });

  it('does not emit a self type binding keyed by the extension function name', () => {
    const captures = captureTexts(`
      fun String.slug(): String = this
    `);

    const spuriousSelfBinding = captures.find(
      (match) =>
        match['@type-binding.self'] !== undefined &&
        match['@type-binding.name'] === 'slug' &&
        match['@type-binding.type'] === 'String',
    );

    expect(spuriousSelfBinding).toBeUndefined();
  });

  it('retains the receiver of an extension function as this', () => {
    const captures = captureTexts('fun Ctx.run() { work() }');
    expect(
      captures.some(
        (match) =>
          match['@type-binding.self'] !== undefined &&
          match['@type-binding.name'] === 'this' &&
          match['@type-binding.type'] === 'Ctx',
      ),
    ).toBe(true);
  });
});

describe('Kotlin package-qualified call bindings (#3498 follow-up)', () => {
  /** Every interpreted type binding for `x`, as `rawTypeName/source`. An
   *  untyped binding (#4483) gives `x` no type, so it is left out. */
  function bindingsOfX(source: string): string[] {
    return emitKotlinScopeCaptures(source, 'fixture.kt')
      .filter(
        (match) =>
          match['@type-binding.name']?.text === 'x' && match['@type-binding.untyped'] === undefined,
      )
      .map((match) => interpretKotlinTypeBinding(match))
      .filter((binding) => binding !== null)
      .map((binding) => `${binding.rawTypeName}/${binding.source}`)
      .sort();
  }

  it.each([
    ['fun f() { val x = kqfmod.make() }', 'kqfmod.make'],
    ['fun f() { val x = com.acme.mod.make() }', 'com.acme.mod.make'],
    ['fun f() { val x = com.acme\n  .mod.make(1) }', 'com.acme.mod.make'],
  ])('keeps the whole package path of %j', (source, path) => {
    expect(bindingsOfX(source)).toEqual([`${path}()/constructor-inferred`]);
  });

  it.each([
    ['a parameter', 'fun f(kqfmod: Shadow) { val x = kqfmod.make() }', 'kqfmod.make'],
    ['an untyped local', 'fun f() { val kqfmod = load(); val x = kqfmod.make() }', 'kqfmod.make'],
    [
      'a property',
      'class P(val kqfmod: Shadow) { fun f() { val x = kqfmod.make() } }',
      'kqfmod.make',
    ],
    ['an import', 'import other.kqfmod\nfun f() { val x = kqfmod.make() }', 'kqfmod.make'],
    [
      'an import alias',
      'import other.Thing as kqfmod\nfun f() { val x = kqfmod.make() }',
      'kqfmod.make',
    ],
    ['a lambda parameter', 'fun f() { run { kqfmod -> val x = kqfmod.make() } }', 'kqfmod.make'],
    ['the implicit lambda parameter', 'fun f() { run { val x = it.make() } }', 'it.make'],
  ])('defers a shadowable %s to semantic lookup', (_label, source, callee) => {
    expect(bindingsOfX(source)).toEqual([`${callee}()/constructor-inferred`]);
  });

  it.each([
    ['a class name', 'fun f() { val x = Holder.create() }'],
    ['a safe call', 'fun f() { val x = kqfmod?.make() }'],
    ['a call in the chain', 'fun f() { val x = kqfmod.make().next() }'],
    ['this', 'fun f() { val x = this.make() }'],
  ])('binds nothing when the head is %s', (_label, source) => {
    expect(bindingsOfX(source)).toEqual([]);
  });
});

describe('Kotlin arguments for overload selection', () => {
  const argumentTypes = (source: string) =>
    captureTexts(source)
      .filter((match) => match['@reference.name'] === 'pick')
      .map((match) => JSON.parse(match['@reference.parameter-types']));

  it('keeps literal widths and local parameter types', () => {
    expect(
      argumentTypes('fun test(x: Long) { val y = 2f; pick(x, y, 5L, 3_000_000_000, 1.0, 5) }'),
    ).toEqual([['Long', 'Float', 'Long', 'Long', 'Double', 'Int']]);
  });

  it('defers uppercase calls and their inferred locals until package functions are visible', () => {
    expect(argumentTypes('fun test() { val x = Box(); pick(Box(1), x, 2) }')).toEqual([
      ['', '', 'Int'],
    ]);
  });

  it('clears deferred argument calls when replaying an older Kotlin capture', () => {
    const filePath = 'factory.kt';
    emitKotlinScopeCaptures('fun use() = sink.take(Box())', filePath);
    const captured = collectKotlinCaptureSideChannel(filePath);
    expect(Object.values(captured?.argumentCalls ?? {})).toHaveLength(1);
    const old = { ...captured };
    delete old.argumentCalls;
    applyKotlinCaptureSideChannel({ filePath, captureSideChannel: old } as ParsedFile);
    expect(collectKotlinCaptureSideChannel(filePath)?.argumentCalls).toBeUndefined();
  });

  it('restores outer arguments after catch and destructuring scopes', () => {
    const source = `fun test(e: Int, pairs: List<Pair<String, String>>) {
      try { pick(e) } catch (e: Exception) { pick(e) }
      pairs.forEach { (e, other) -> pick(e) }
      pairs.forEach { pick(e) }
    }`;
    expect(argumentTypes(source)).toEqual([['kotlin.Int'], ['Exception'], [''], ['kotlin.Int']]);
  });

  it.each(['when (x) { is Item -> pick(x) }', 'val item = x as Item; pick(x)'])(
    'keeps the argument unknown after a type test or cast in %s',
    (body) => {
      expect(argumentTypes(`fun test(x: Base) { ${body} }`)).toEqual([['']]);
    },
  );

  it('keeps nullability and scopes a positive smart cast to its branch', () => {
    const source = `fun test(x: Base, xs: Array<Base>, y: Base?) {
      pick(x)
      if (x is Item) pick(x)
      pick(x)
      pick(xs, y)
      if (y != null) pick(y)
    }`;
    expect(argumentTypes(source)).toEqual([['Base'], ['Item'], ['Base'], ['', 'Base?'], ['Base']]);
  });

  it('declines named and spread arguments', () => {
    const source = `fun test(xs: Array<Base>) {
      pick(1, x = 2)
      pick(*xs)
    }`;
    expect(argumentTypes(source)).toEqual([['', ''], ['']]);
  });

  it('clears safe calls when an older parse replaces this file', () => {
    const filePath = 'nullable.kt';
    emitKotlinScopeCaptures('fun use(x: String?) { x?.tag(); x.tag() }', filePath);
    const data = collectKotlinCaptureSideChannel(filePath);
    expect(data?.safeCalls).toHaveLength(1);
    const old = { ...data };
    delete old.safeCalls;
    applyKotlinCaptureSideChannel({ filePath, captureSideChannel: old } as ParsedFile);
    expect(collectKotlinCaptureSideChannel(filePath)?.safeCalls).toBeUndefined();
  });
});

describe('Kotlin locals of unknown type (#4483)', () => {
  /** The untyped bindings of `x`, by the text of their anchor. */
  function untypedOfX(source: string): string[] {
    return captureTexts(source)
      .filter(
        (match) =>
          match['@type-binding.name'] === 'x' && match['@type-binding.untyped'] !== undefined,
      )
      .map((match) => match['@type-binding.annotation'] ?? '');
  }

  it.each([
    [
      'an if expression of unknown branches',
      'fun f(x: A) { val x = if (c) a else b }',
      'val x = if (c) a else b',
    ],
    [
      'an if expression whose branches differ',
      'fun f(x: A, a: B, b: C) { val x = if (c) a else b }',
      'val x = if (c) a else b',
    ],
    ['an elvis of an unknown value', 'fun f(x: A) { val x = a ?: b }', 'val x = a ?: b'],
    [
      'an elvis whose fallback has another type',
      'fun f(x: A, a: B?, b: C) { val x = a ?: b }',
      'val x = a ?: b',
    ],
    [
      'a read of a local class member after the class',
      'fun f(x: A) {\n  class H { val m = B() }\n  val x = m\n}',
      'val x = m',
    ],
    ['a destructuring', 'fun f(x: A) { val (x, y) = load() }', 'val (x, y) = load()'],
    ['a block local', 'fun f(x: A) { if (c) { val x = a!! } }', 'val x = a!!'],
    ['a copy of a vararg parameter', 'fun f(vararg x: A) { val x = x }', 'val x = x'],
  ])('binds %s with no type, so it hides the parameter', (_label, source, anchor) => {
    expect(untypedOfX(source)).toEqual([anchor]);
  });

  /** The types the other bindings of `x` (not the parameter's) give it. */
  function typedOfX(source: string): string[] {
    return captureTexts(source)
      .filter(
        (match) =>
          match['@type-binding.name'] === 'x' &&
          match['@type-binding.untyped'] === undefined &&
          match['@type-binding.parameter'] === undefined,
      )
      .map((match) => match['@type-binding.type'] ?? '');
  }

  it.each([
    ['a written type', 'fun f(x: A) { val x: B = a }', 'B'],
    ['a call the query types by its callee', 'fun f(x: A) { val x = load() }', 'load'],
    ['a package-qualified call', 'fun f(x: A) { val x = kqfmod.make() }', 'kqfmod.make'],
    ['a destructured written type', 'fun f(x: A) { val (x: B, y) = load() }', 'B'],
  ])('leaves %s typed', (_label, source, type) => {
    expect(untypedOfX(source)).toEqual([]);
    expect(typedOfX(source)).toEqual([type]);
  });
});

describe('Kotlin locals typed from the value they read (#4483)', () => {
  /** The types the locals named `x` bind, distinct and sorted. */
  function localTypesOfX(source: string): string[] {
    return [
      ...new Set(
        captureTexts(source)
          .filter(
            (match) =>
              match['@type-binding.name'] === 'x' &&
              match['@type-binding.annotation'] !== undefined &&
              match['@type-binding.untyped'] === undefined,
          )
          .map((match) => match['@type-binding.type'] ?? ''),
      ),
    ].sort();
  }

  it.each([
    ['a copy of the parameter', 'fun f(x: A) { val x = x }', 'A'],
    ['a var copy of the parameter', 'fun f(x: A) { var x = x }', 'A'],
    ['an elvis on the parameter', 'fun f(x: A?) { val x = x ?: return }', 'A'],
    ['a not-null assertion', 'fun f(x: A?) { val x = x!! }', 'A'],
    ['parentheses', 'fun f(x: A) { val x = (x) }', 'A'],
    [
      'a when that returns otherwise',
      'fun f(x: A?) { val x = when { x != null -> x; else -> return } }',
      'A',
    ],
    [
      'an if whose branches agree up to nullability',
      'fun f(x: A, a: B, b: B?) { val x = if (c) a else b }',
      'B',
    ],
    [
      'an if with a null branch',
      'fun f(x: A, a: B) { val x = if (c) { log(); a } else null }',
      'B',
    ],
    ['an elvis on another parameter', 'fun f(x: A, a: B?, b: B) { val x = a ?: b }', 'B'],
    ['an elvis with a null fallback', 'fun f(x: A, a: B?) { val x = a ?: null }', 'B'],
    ['a block copy of the parameter', 'fun f(x: A) { if (c) { val x = x } }', 'A'],
    ['a nested function parameter', 'fun f(x: A) { fun g(x: B) { val x = x } }', 'B'],
  ])('types %s', (_label, source, type) => {
    expect(localTypesOfX(source)).toEqual([type]);
  });

  it('reads the outer parameter again after a nested function', () => {
    expect(localTypesOfX('fun f(x: A) { fun g(x: B) {}; val x = x }')).toEqual(['A']);
  });

  it.each([
    ['a loop variable', 'fun f(xs: List<A>) { for (x in xs) {}; if (c) { val xs: List<B> = l } }'],
    [
      'a loop variable before a same-scope shadow',
      'fun f(xs: List<A>) { for (x in xs) {}; val xs: List<B> = l }',
    ],
    [
      'a lambda parameter',
      'fun f(xs: List<A>) { xs.forEach { x -> }; if (c) { val xs: List<B> = l } }',
    ],
  ])('types %s from the declaration in scope, not a later shadow', (_label, source) => {
    expect(localTypesOfX(source)).toEqual(['A']);
  });
});

describe('Kotlin nominal projections', () => {
  it('preserves keyword boundaries, soft names and escaped names', () => {
    expect(kotlinNominalType('Map < *, Slot < in  `out String` > > ?')).toBe(
      'Map<*,Slot<in `out String`>>?',
    );
    expect(kotlinNominalType('Slot<out>')).toBe('Slot<out>');
    expect(kotlinNominalType('Slot<out.Payload>')).toBe('Slot<out.Payload>');
    expect(kotlinNominalType('Slot<out Payload>')).toBe('Slot<out Payload>');
    expect(kotlinNominalType('Slot<outPayload>')).toBe('Slot<outPayload>');
  });

  it.each(['*', 'Slot<in>', 'Slot<in *>', 'Slot<*?>', 'Slot<*,>', 'Slot<out in X>'])(
    'declines malformed projection %s',
    (type) => expect(kotlinNominalType(type)).toBeNull(),
  );
});
