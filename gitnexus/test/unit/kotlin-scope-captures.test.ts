import { extractParsedFile } from '../../src/core/ingestion/scope-extractor-bridge.js';
import { kotlinProvider } from '../../src/core/ingestion/languages/kotlin.js';
import {
  acceptsArgumentNames,
  kotlinArityCompatibility,
} from '../../src/core/ingestion/languages/kotlin/arity.js';
import { describe, expect, it } from 'vitest';
import type { ParsedFile } from 'gitnexus-shared';
import {
  applyKotlinCaptureSideChannel,
  collectKotlinCaptureSideChannel,
  setKotlinWorkspaceFacts,
} from '../../src/core/ingestion/languages/kotlin/capture-side-channel.js';
import { emitKotlinScopeCaptures } from '../../src/core/ingestion/languages/kotlin/captures.js';
import {
  interpretKotlinTypeBinding,
  normalizeKotlinType,
} from '../../src/core/ingestion/languages/kotlin/interpret.js';
import { kotlinNominalType } from '../../src/core/ingestion/languages/kotlin/nullable-heritage.js';
import { kotlinScopeResolver } from '../../src/core/ingestion/languages/kotlin/scope-resolver.js';

function captureTexts(source: string): Array<Record<string, string>> {
  return emitKotlinScopeCaptures(source, 'fixture.kt').map((match) =>
    Object.fromEntries(Object.entries(match).map(([tag, capture]) => [tag, capture.text])),
  );
}

describe('Kotlin scope captures', () => {
  it.each([
    ['(String) -> List<User>', '(String) -> List<User>'],
    ['suspend (pkg.Key) -> pkg.List<User>?', 'suspend (pkg.Key) -> pkg.List<User>?'],
    ['List<() -> List<User>>', 'List'],
    ['Outer<() -> String>.Inner<pkg.User>?', 'Inner'],
    ['Outer<() -> String>.Inner', 'Inner'],
    ['Outer<() -> String>.Inner?', 'Inner'],
    ['kotlin.collections.Map.Entry<String, User>', 'Map.Entry'],
    ['MutableMap.MutableEntry<String, User>', 'MutableMap.MutableEntry'],
    ['domain.Entry<String, User>', 'Entry'],
  ])('normalizes the outer binding of %s', (type, expected) => {
    expect(normalizeKotlinType(type)).toBe(expected);
  });

  it('indexes every overload under the package sibling lookup name', () => {
    const parsed = extractParsedFile(
      kotlinProvider,
      'package api\nfun choose(x: Int) = 1\nfun choose(x: Long) = 2\n',
      'Api.kt',
    )!;
    const module = parsed.scopes.find((scope) => scope.id === parsed.moduleScope);
    const overloads = module?.bindings.get('choose');
    expect(overloads?.map(({ def }) => def.qualifiedName)).toEqual(['choose', 'choose']);
    expect(new Set(overloads?.map(({ def }) => def.nodeId)).size).toBe(2);
  });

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
        CallbackBuild { 1 }
        CallbackBuild(2) { 1 }
      }
    `);

    const forEach = captures.find(
      (match) =>
        match['@reference.call.member'] === 'items.forEach { println(it) }' &&
        match['@reference.name'] === 'forEach',
    );

    expect(forEach?.['@reference.arity']).toBe('1');
    expect(
      captures
        .filter((match) => match['@reference.name'] === 'CallbackBuild')
        .map((match) => [match['@reference.arity'], match['@reference.trailing-lambda']]),
    ).toEqual([
      ['1', 'true'],
      ['2', 'true'],
    ]);
  });

  it('records a sole lambda with its explicit arity or implicit parameter', () => {
    const captures = captureTexts(`
      fun run() {
        consume { it }
        consume { -> }
        consume { value -> }
        consume({ left, right -> })
        consume { typed: Int -> }
      }
    `);
    const args = captures
      .filter((m) => m['@reference.name'] === 'consume')
      .map((m) => JSON.parse(m['@reference.parameter-types']));
    expect(args).toEqual([['<lambda>'], ['<lambda>0'], ['<lambda>1'], ['<lambda>2'], ['']]);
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

  it('retains loop positions when they are the only facts in a file', () => {
    const filePath = 'workspace-only/Loop.kt';
    setKotlinWorkspaceFacts(filePath, ['3:5']);
    try {
      expect(collectKotlinCaptureSideChannel(filePath)?.loopReturns).toEqual(['3:5']);
    } finally {
      setKotlinWorkspaceFacts(filePath);
    }
  });

  it('records functional interfaces with or without modifiers, but not their ordinary peers', () => {
    const file = 'sam/Actions.kt';
    emitKotlinScopeCaptures(
      `fun interface Action { fun run(): String }
internal fun interface Local { fun call(): Int }
interface Ordinary { fun run(): String }
`,
      file,
    );
    expect(collectKotlinCaptureSideChannel(file)?.lambdaTypes?.declarations).toEqual([
      ['1:14', 'public'],
      ['2:23', 'internal'],
    ]);
  });

  it('retains a private nominal alias and its written target for overload resolution', () => {
    const file = 'aliases/Hidden.kt';
    emitKotlinScopeCaptures('package lib\nprivate typealias Int = String\n', file);
    expect(collectKotlinCaptureSideChannel(file)?.lambdaTypes?.aliases).toEqual([
      ['2:18', 'private', 'String', 'String'],
    ]);
  });

  it.each([
    ['include("app", /* nested */ ":lib:shared")', ['app', 'lib/shared']],
    ['include(":known", *projects)', ['known', null]],
    ['settings.include(rootName)', [null]],
    ['if (flag) include(":feature")', [null]],
    ['include( /* root */ ":shared")', ['shared']],
    ['rootProject.name = "simple"', []],
  ] as const)('keeps project boundary evidence for %s', (settings, expected) => {
    const file = 'dynamic/settings.gradle.kts';
    try {
      emitKotlinScopeCaptures(settings + '\n', file);
      expect(collectKotlinCaptureSideChannel(file)?.gradleProjects).toEqual(expected);
    } finally {
      setKotlinWorkspaceFacts(file);
    }
  });

  it('retains included projects when they are the only facts in a settings file', () => {
    const filePath = 'workspace-only/settings.gradle.kts';
    setKotlinWorkspaceFacts(filePath, undefined, ['lib']);
    try {
      expect(collectKotlinCaptureSideChannel(filePath)?.gradleProjects).toEqual(['lib']);
    } finally {
      setKotlinWorkspaceFacts(filePath);
    }
  });

  it('drops projects from a Gradle settings file absent in the next workspace', async () => {
    const filePath = 'previous/settings.gradle.kts';
    emitKotlinScopeCaptures('include(":lib")\n', filePath);
    expect(collectKotlinCaptureSideChannel(filePath)?.gradleProjects).toEqual(['lib']);

    await kotlinScopeResolver.loadResolutionConfig?.('/next-workspace');

    expect(collectKotlinCaptureSideChannel(filePath)?.gradleProjects).toBeUndefined();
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

  it('preserves scalar argument shape on a single literal-receiver member call', () => {
    const captures = captureTexts(`
      fun interface Runner { fun run(): Int }
      fun Int.Runner(value: Int): Int = this + value

      fun run() {
        1.Runner(2)
      }
    `);

    const calls = captures.filter((match) => match['@reference.name'] === 'Runner');
    expect(calls).toHaveLength(1);
    expect(calls[0]['@reference.call.member']).toBe('1.Runner(2)');
    expect(calls[0]['@reference.single-scalar-literal']).toBe('true');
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

  it('retains collection arguments on inferred locals and lambda receivers', () => {
    const matches = captureTexts(`
      fun f(groups: List<List<User>>, users: List<User>?) {
        val copy = groups
        for (group in groups) group.save()
        users?.let { it.save() }
        users.let { it?.save() }
      }
    `);
    const types = (name: string) =>
      matches
        .filter((match) => match['@type-binding.name'] === name)
        .map((match) => match['@type-binding.type']);
    expect(types('copy')).toContain('List<List<User>>');
    expect(types('group')).toContain('List<User>');
    expect(types('it')).toEqual(['List<User>', 'List<User>?']);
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
    emitKotlinScopeCaptures(
      'fun use() = sink.take(Box())\nfun tag() = sink.tag(text = "hi")',
      filePath,
    );
    const captured = collectKotlinCaptureSideChannel(filePath);
    expect(Object.values(captured?.argumentCalls ?? {})).toHaveLength(1);
    expect(Object.values(captured?.namedArgumentTypes ?? {})).toEqual([['String']]);
    const old = { ...captured };
    delete old.argumentCalls;
    delete old.namedArgumentTypes;
    applyKotlinCaptureSideChannel({ filePath, captureSideChannel: old } as ParsedFile);
    expect(collectKotlinCaptureSideChannel(filePath)?.argumentCalls).toBeUndefined();
    expect(collectKotlinCaptureSideChannel(filePath)?.namedArgumentTypes).toBeUndefined();
  });

  it('restores outer arguments after catch and destructuring scopes', () => {
    const source = `fun test(e: Int, pairs: List<Pair<String, String>>) {
      try { pick(e) } catch (e: Exception) { pick(e) }
      pairs.forEach { (e, other) -> pick(e) }
      pairs.forEach { pick(e) }
    }`;
    expect(argumentTypes(source)).toEqual([['<Int>'], ['Exception'], [''], ['<Int>']]);
  });

  it('limits an opaque when subject to the entries that may narrow it', () => {
    const source = 'fun test(x: Base) { when (x) { is Item -> pick(x) }; pick(x) }';
    expect(argumentTypes(source)).toEqual([[''], ['Base']]);
  });

  it.each([
    ['as', 'Item'],
    ['as?', 'Base'],
  ])('uses the type guaranteed after an assigned %s cast', (operator, expected) => {
    const body = `val item = x ${operator} Item; pick(x)`;
    expect(argumentTypes(`fun test(x: Base) { ${body} }`)).toEqual([[expected]]);
  });

  it.each([
    'if (x is Item && pick(x) == "item") pick(x)',
    'if (x !is Item || pick(x) != "item") return; pick(x)',
  ])('narrows the right operand and the guarded call in %s', (body) => {
    expect(argumentTypes(`fun test(x: Base) { ${body} }`)).toEqual([['Item'], ['Item']]);
  });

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

  it('ends a smart cast only on writes to the checked binding', () => {
    const source = `fun test(input: Base?, other: Box) {
      var x: Base? = input
      if (x != null) {
        other.x = null
        run { var x: Base? = input; x = null }
        pick(x)
        x = null
        pick(x)
      }
    }`;
    expect(argumentTypes(source)).toEqual([['Base'], ['Base?']]);
  });

  it.each(['x = Base()', 'x += 1', 'x++', '--x'])('ends a guard refinement at %s', (write) => {
    const source = `fun test(input: Base) {
        var x: Base = input
        if (x !is Item) return
        pick(x)
        ${write}
        pick(x)
      }`;
    expect(argumentTypes(source)).toEqual([['Item'], ['Base']]);
  });

  it('preserves spread elements without assigning positional types to named arguments', () => {
    const source = `fun test(xs: Array<Base>, ns: IntArray, vararg vs: String) {
      pick(1, x = 2)
      pick(*xs)
      pick(*ns)
      pick(*vs)
      pick(vs)
      val local: Array<String> = vs
      pick(*local)
      pick(*unknown)
    }`;
    expect(argumentTypes(source)).toEqual([
      ['', ''],
      ['Base'],
      ['kotlin.Int'],
      ['String'],
      [''],
      ['String'],
      [''],
    ]);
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
