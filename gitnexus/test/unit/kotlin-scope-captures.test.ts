import { extractParsedFile } from '../../src/core/ingestion/scope-extractor-bridge.js';
import { kotlinProvider } from '../../src/core/ingestion/languages/kotlin.js';
import {
  acceptsArgumentNames,
  kotlinArityCompatibility,
} from '../../src/core/ingestion/languages/kotlin/arity.js';
import { describe, expect, it } from 'vitest';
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

  it('checks secondary constructor labels, required slots and the trailing callable through the extracted definition', () => {
    const source = `class Secondary { constructor(value: Int, vararg xs: Int, optional: Int = 0, done: () -> Int) {} }`;
    const parsed = extractParsedFile(kotlinProvider, source, 'Secondary.kt');
    const ctor = parsed?.localDefs.find((def) => def.type === 'Constructor');
    expect(ctor).toMatchObject({
      parameterNames: ['value', 'xs', 'optional', 'done'],
      requiredParameterNames: ['value', 'done'],
      variadicParameter: {
        index: 1,
        name: 'xs',
        requiredAfter: ['done'],
        trailingLambdaName: 'done',
      },
    });
    if (!ctor) throw new Error('expected secondary constructor');
    expect(
      kotlinArityCompatibility(ctor, {
        arity: 2,
        namedArguments: ['other'],
        hasTrailingLambda: true,
      }),
    ).toBe('incompatible');
    expect(
      kotlinArityCompatibility(ctor, {
        arity: 2,
        namedArguments: ['value'],
        hasTrailingLambda: true,
      }),
    ).toBe('compatible');
  });

  it('rejects repeated argument labels even when the argument count fits', () => {
    const source = `fun f(a: Int, b: Int = 0) = a + b
      fun duplicate() = f(a = 1, a = 2)
      fun reordered() = f(b = 2, a = 1)`;
    const parsed = extractParsedFile(kotlinProvider, source, 'Labels.kt');
    const def = parsed?.localDefs.find(
      (candidate) => candidate.type === 'Function' && candidate.parameterCount === 2,
    );
    if (!def || !parsed) throw new Error('expected function f');
    const calls = parsed.referenceSites.filter((site) => site.kind === 'call' && site.name === 'f');
    expect(calls.map((site) => site.namedArguments)).toEqual([
      ['a', 'a'],
      ['b', 'a'],
    ]);
    expect(
      calls.map((site) => kotlinArityCompatibility(def, { ...site, arity: site.arity ?? -1 })),
    ).toEqual(['incompatible', 'compatible']);
  });

  it('binds mixed named and positional arguments in Kotlin source order', () => {
    const source = `fun f(a: Int = 0, b: Int, c: Int) = a + b + c
      fun v(vararg xs: Int, a: Int, b: Int) = a + b
      fun mix() {
        f(a=1, 2, 3)
        f(1, b=2, 3)
        f(1, c=3, b=2)
        f(1, 2, a=3)
        f(b=2, 1, c=3)
        f(1, c=3, 2)
        v(xs=intArrayOf(1), 2, 3)
        // The leading positional value is absorbed by xs, so kotlinc leaves b unsupplied here.
        v(1, a=2, 3)
        v(1, xs=intArrayOf(2), b=3)
      }`;
    const parsed = extractParsedFile(kotlinProvider, source, 'Mixed.kt');
    if (!parsed) throw new Error('expected parsed mixed calls');
    const functions = new Map(parsed.localDefs.map((def) => [def.qualifiedName, def]));
    const verdicts = parsed.referenceSites
      .filter((site) => ['f', 'v'].includes(site.name) && site.kind === 'call')
      .map((site) => {
        const def = functions.get(site.name);
        if (!def || site.arity === undefined) throw new Error('expected complete callable facts');
        return kotlinArityCompatibility(def, { ...site, arity: site.arity });
      });
    expect(verdicts).toEqual([
      'compatible',
      'compatible',
      'compatible',
      'incompatible',
      'incompatible',
      'incompatible',
      'compatible',
      'incompatible',
      'incompatible',
    ]);
  });

  it('reads declaration labels linearly for reordered and mixed arguments', () => {
    for (const size of [16, 32, 64, 128]) {
      const labels = Array.from({ length: size }, (_, i) => `arg${i}`);
      let reads = 0;
      const declared = new Proxy(labels, {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
          return Reflect.get(target, key, receiver);
        },
      });
      expect(acceptsArgumentNames(declared, [...labels].reverse())).toBe(true);
      expect(reads).toBeLessThanOrEqual(size);
      reads = 0;
      const positions = labels.map((_, i) => i).filter((i) => i % 2 === 0);
      expect(
        kotlinArityCompatibility(
          {
            nodeId: 'mixed',
            type: 'Function',
            filePath: 'Mixed.kt',
            parameterCount: size,
            parameterNames: declared,
          },
          {
            arity: size,
            namedArguments: positions.map((i) => labels[i]),
            namedArgumentPositions: positions,
          },
        ),
      ).toBe('compatible');
      expect(reads).toBeLessThanOrEqual(2 * size + 1);
      expect(acceptsArgumentNames(undefined, [labels[0], labels[0]])).toBe(false);
    }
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

  it('keeps literal-receiver extension fallback for extension-call candidates', () => {
    const captures = captureTexts(`
      fun String.slug(): String = this

      fun run() {
        "hello".slug()
      }
    `);

    const slugFreeCall = captures.find(
      (match) =>
        match['@reference.call.free'] === '"hello".slug()' && match['@reference.name'] === 'slug',
    );

    expect(slugFreeCall).toBeDefined();
  });

  it('preserves scalar argument shape on literal-receiver extension fallback', () => {
    const captures = captureTexts(`
      fun interface Runner { fun run(): Int }
      fun Int.Runner(value: Int): Int = this + value

      fun run() {
        1.Runner(2)
      }
    `);

    const runnerFreeCall = captures.find(
      (match) =>
        match['@reference.call.free'] === '1.Runner(2)' && match['@reference.name'] === 'Runner',
    );

    expect(runnerFreeCall?.['@reference.single-scalar-literal']).toBe('true');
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
  /** Every interpreted type binding for `x`, as `rawTypeName/source`. */
  function bindingsOfX(source: string): string[] {
    return emitKotlinScopeCaptures(source, 'fixture.kt')
      .filter((match) => match['@type-binding.name']?.text === 'x')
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
