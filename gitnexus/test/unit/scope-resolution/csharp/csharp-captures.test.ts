/**
 * Low-level coverage for `emitCsharpScopeCaptures`, focused on the C# analogs of
 * the Java #1928 parsing-layer fixes:
 *
 *   - F35: qualified / qualified-generic constructor calls bind the simple-name
 *          tail as @reference.name (not the raw `Ns.Foo` text).
 *   - F38: `: base(...)` / `: this(...)` constructor initializers are captured as
 *          @reference.call.constructor references with arity.
 */
import { describe, it, expect } from 'vitest';
import { emitCsharpScopeCaptures } from '../../../../src/core/ingestion/languages/csharp/captures.js';
import { collectExtensionFacts } from '../../../../src/core/ingestion/languages/csharp/extension-facts.js';
import { getCsharpParser } from '../../../../src/core/ingestion/languages/csharp/query.js';
import { recoverNativeTypeParameters } from '../../../../src/core/ingestion/languages/csharp/generic-parameter-recovery.js';
import {
  beginIndexerBases,
  collectCsharpIndexerBases,
} from '../../../../src/core/ingestion/languages/csharp/indexer-bases.js';

it('retains static index members when they are the only captured facts', () => {
  const facts = beginIndexerBases('Source.cs');
  facts.staticIndexMembers = { '1:0': [['Key', '()int']] };
  expect(collectCsharpIndexerBases('Source.cs')?.staticIndexMembers).toEqual(
    facts.staticIndexMembers,
  );
  expect(collectCsharpIndexerBases('Source.cs')).toBeUndefined();
});

it('retains the type parameter of a top-level local function across capture', () => {
  emitCsharpScopeCaptures('static void Visit<T>(T value) {}', 'Program.cs');
  const facts = collectCsharpIndexerBases('Program.cs');
  expect(Object.values(facts?.genericParameters ?? {})).toContainEqual([['T', true]]);
});

it('emits one declaration for a generic delegate', () => {
  const groups = emitCsharpScopeCaptures('public delegate T Factory<T>(T x);', 'Delegate.cs');
  const delegates = groups.filter((group) => group['@declaration.delegate']);
  expect(delegates).toHaveLength(1);
  expect(delegates[0]['@declaration.name']?.text).toBe('Factory');
  expect(delegates[0]['@declaration.type-parameters']?.text).toBe('<T>');
});

it.each([
  'class A<@T> where T : class {}',
  'class A<T> where @T : class {}',
  'class A<@T> where @T : class {}',
  'class A<\\u0054> where T : class {}',
])('matches the constraint by identifier value in %s', (source) => {
  emitCsharpScopeCaptures(source, 'Generic.cs');
  const facts = collectCsharpIndexerBases('Generic.cs');
  expect(Object.values(facts?.genericParameters ?? {})).toEqual([[['T', false]]]);
});

it.each([
  'class A<@T> where T : Base {}',
  'class A<T> where @T : Base {}',
  'class A<\\u0054> where T : Base {}',
  'class A { void M<@T>() where T : Base {} }',
])('records a nominal bound under the semantic parameter name in %s', (source) => {
  const groups = emitCsharpScopeCaptures(source, 'Bounds.cs');
  const entries = groups.flatMap((group) => group['@scope.type-parameters']?.text ?? []);
  expect(entries).toContain('<T: Base>');
});

describe('null-conditional access', () => {
  const captures = (body: string) =>
    emitCsharpScopeCaptures(`class C { void M(A a) { ${body} } }`, 'C.cs');

  it.each([
    ['a?.B();', { B: 'a' }],
    ['a?.B<int>();', { B: 'a' }],
    ['a?.B().C();', { B: 'a', C: 'a?.B()' }],
    ['a?.B()?.C();', { B: 'a', C: 'a?.B()' }],
    ['a?.B()?.C().D();', { B: 'a', C: 'a?.B()', D: 'a?.B()?.C()' }],
    ['a?.F.B();', { B: 'a?.F' }],
    ['a?[0].B();', { B: 'a?[0]' }],
    ['x.Y(z)?.B();', { Y: 'x', B: 'x.Y(z)' }],
    ['var x = a?.F ?? b?.B();', { B: 'b' }],
    ['a?.B(b?.C().D());', { B: 'a', C: 'b', D: 'b?.C()' }],
  ])('reads every call receiver as written in %s', (body, expected) => {
    const calls = captures(body).filter((match) => match['@reference.call.member']);
    const receivers = calls.map((match) => [
      match['@reference.name']?.text,
      match['@reference.receiver']?.text,
    ]);
    expect(Object.fromEntries(receivers)).toEqual(expected);
    expect(receivers).toHaveLength(Object.keys(expected).length);
  });

  // Climbing to the `?` from every link is cubic: 31 s for half this length, so the
  // test would time out. One index for each tree reads 400 links in 0.2 s.
  it('reads the receivers of a long chain without a climb from every link', () => {
    const receivers = captures(`a?.B()${'.B()'.repeat(800)};`)
      .filter((match) => match['@reference.call.member'])
      .map((match) => match['@reference.receiver']?.text.length);
    const expected = Array.from({ length: 800 }, (_, link) => 'a?.B()'.length + 4 * link);
    expect(receivers.sort((a = 0, b = 0) => a - b)).toEqual(['a'.length, ...expected]);
  });

  it.each([
    'var u = a?.F.Get();',
    'var u = await a?.F.Get();',
    'var u = a?.F()?.G.Get();',
    'var u = a?.F()?.G()?.H.Get();',
  ])('types a local from the last member call in %s', (body) => {
    const aliases = captures(body).filter((match) => match['@type-binding.alias']);
    expect(aliases.map((match) => match['@type-binding.type']?.text)).toEqual(['Get']);
  });
});

it('types an indexer only outside conditional code', () => {
  const source = `#if OUTER
class C {
  public int this[int i] => i;
#if NET
#if X64
  public long this[long i] => i;
#endif
  public string this[string s] => s;
#endif
  public char this[char c] => c;
}
#endif`;
  const types = emitCsharpScopeCaptures(source, 'Indexers.cs')
    .filter((match) => match['@declaration.parameter-types'])
    .map((match) => [
      match['@declaration.parameter-types']?.text,
      match['@declaration.field-type']?.text,
    ]);
  expect(types).toEqual([
    ['["int"]', 'int'],
    ['["long"]', undefined],
    ['["string"]', undefined],
    ['["char"]', 'char'],
  ]);
});

function ctorRefs(src: string) {
  return emitCsharpScopeCaptures(src, 'C.cs')
    .filter((m) => m['@reference.call.constructor'] !== undefined)
    .map((m) => ({
      name: m['@reference.name']?.text,
      qualified: m['@reference.call.constructor.qualified']?.text,
      qualifiedName: m['@reference.qualified-name']?.text,
      arity: m['@reference.arity']?.text,
    }));
}

const wrap = (expr: string) => `class C { void M() { ${expr} } }`;

it.each([
  ['type_parameter', 'nint', '/* é界😀 */ class C { public static void A<nint>() { Alpha(); } }'],
  ['using_directive', 'nuint', '// é界😀\r\nusing nuint = System.String; class Model {}'],
])('preserves UTF-16 offsets while recovering a %s after Unicode', (kind, spelling, source) => {
  const parsed = getCsharpParser().parse(source);
  const { rootNode } = recoverNativeTypeParameters(parsed, source);
  expect(rootNode.hasError).toBe(false);
  const token = rootNode.descendantsOfType(kind)[0]?.childForFieldName('name');
  const offset = source.indexOf(spelling);
  expect(offset).not.toBe(Buffer.byteLength(source.slice(0, offset)));
  expect(token?.startIndex).toBe(offset);
  expect(token?.endIndex).toBe(offset + spelling.length);
  expect(token?.text).toBe(spelling);
});

it('recovers adjacent native-named type parameters without moving later declarations or calls', () => {
  const source = `class Native {
    public static void A<nint>() { Alpha(); }
    public static void B<nuint>() { Beta(); }
    public void Tail() { Gamma(); }
  }`;
  const groups = emitCsharpScopeCaptures(source, 'Native.cs');
  const lines = source.split('\n');
  const names = groups.flatMap((group) => {
    const name = group['@declaration.name'] ?? group['@reference.name'];
    if (!name) return [];
    const { startLine, startCol, endCol } = name.range;
    expect(lines[startLine - 1].slice(startCol, endCol)).toBe(name.text);
    return [name.text];
  });
  expect(names).toEqual(['Native', 'A', 'Alpha', 'B', 'Beta', 'Tail', 'Gamma']);
});

it('recovers native-named aliases at file scope and keeps local using declarations intact', () => {
  const source = [
    '// π',
    'using /* alias */ nint = Index;',
    'using nuint = System.String;',
    'class Model { void Read() { using nint local = Create(); } }',
  ].join('\r\n');
  const groups = emitCsharpScopeCaptures(source, 'Model.cs');
  const aliases = groups.flatMap((group) => {
    const alias = group['@import.alias'];
    if (!alias) return [];
    // Synthetic import captures span the entire using directive.
    const { startLine, startCol, endCol } = alias.range;
    expect(source.split('\r\n')[startLine - 1].slice(startCol, endCol)).toBe(
      group['@import.statement']?.text,
    );
    return [[alias.text, group['@import.source']?.text]];
  });
  expect(aliases).toEqual([
    ['nint', 'Index'],
    ['nuint', 'System.String'],
  ]);
  const call = groups.find((group) => group['@reference.name']?.text === 'Create');
  expect(call?.['@reference.name']?.range.startCol).toBe(source.split('\r\n')[3].indexOf('Create'));
});

describe('emitCsharpScopeCaptures — qualified constructor names (F35)', () => {
  it('binds the simple name for an unqualified `new Foo()`', () => {
    expect(ctorRefs(wrap('var x = new Foo();'))).toContainEqual({
      name: 'Foo',
      qualified: undefined,
      arity: '0',
    });
  });

  it('binds the simple-name tail for a qualified `new Ns.Foo()`', () => {
    const refs = ctorRefs(wrap('var x = new Ns.Foo();'));
    const foo = refs.find((r) => r.name === 'Foo');
    expect(foo).toBeDefined();
    expect(foo!.qualified).toBe('Ns.Foo');
    expect(foo!.qualifiedName).toBe('Ns.Foo');
    expect(refs.some((r) => r.name === 'Ns.Foo' || r.name === 'Ns')).toBe(false);
  });

  it('binds the simple-name tail for a deeply-nested `new A.B.Foo()`', () => {
    const refs = ctorRefs(wrap('var x = new A.B.Foo();'));
    expect(refs.find((r) => r.name === 'Foo')!.qualified).toBe('A.B.Foo');
    expect(refs.some((r) => ['A', 'B', 'A.B.Foo'].includes(r.name as string))).toBe(false);
  });

  it('binds the simple-name tail for a qualified-generic `new Ns.Box<int>()`', () => {
    const refs = ctorRefs(wrap('var x = new Ns.Box<int>();'));
    const box = refs.find((r) => r.name === 'Box');
    expect(box).toBeDefined();
    expect(box!.qualified).toBe('Ns.Box<int>');
    expect(refs.some((r) => r.name === 'Ns.Box' || r.name === 'int')).toBe(false);
  });

  it('binds the simple name for an unqualified generic `new Box<int>()`', () => {
    const refs = ctorRefs(wrap('var x = new Box<int>();'));
    expect(refs.find((r) => r.name === 'Box')).toBeDefined();
  });

  it('carries argument arity on a qualified constructor call', () => {
    expect(
      ctorRefs(wrap('var x = new Ns.Foo(1, 2, 3);')).find((r) => r.name === 'Foo')!.arity,
    ).toBe('3');
  });

  it('emits exactly one constructor reference per `new` expression', () => {
    expect(ctorRefs(wrap('var x = new Ns.Foo();')).length).toBe(1);
    expect(ctorRefs(wrap('var x = new Ns.Box<int>();')).length).toBe(1);
    expect(ctorRefs(wrap('var x = new A.B.Foo();')).length).toBe(1);
  });

  it('binds the tail for an alias-qualified `new MyAlias::Foo()`', () => {
    const refs = ctorRefs(wrap('var x = new MyAlias::Foo();'));
    expect(refs.find((r) => r.name === 'Foo')).toBeDefined();
    expect(refs.length).toBe(1);
  });

  it('binds the tail for `new global::Foo()`', () => {
    expect(
      ctorRefs(wrap('var x = new global::Foo();')).find((r) => r.name === 'Foo'),
    ).toBeDefined();
  });

  it('binds the tail for an alias-then-qualified `new global::Ns.Foo()`', () => {
    const refs = ctorRefs(wrap('var x = new global::Ns.Foo();'));
    expect(refs.find((r) => r.name === 'Foo')).toBeDefined();
    expect(refs.some((r) => r.name === 'Ns' || r.name === 'global')).toBe(false);
  });
});

describe('emitCsharpScopeCaptures — constructor initializers (F38)', () => {
  it('anchors the call to `base` and keeps the lookup spelling and arity', () => {
    const refs = ctorRefs('class Child : Base { public Child() : base(1, 2) {} }');
    expect(refs).toMatchObject([{ name: 'base', qualifiedName: 'Base', arity: '2' }]);
  });

  it('keeps qualification and type arguments on the base lookup', () => {
    const refs = ctorRefs('class Child : Pkg.Base<int> { public Child() : base() {} }');
    expect(refs).toMatchObject([{ name: 'base', qualifiedName: 'Pkg.Base<int>', arity: '0' }]);
  });

  it('captures `: this(...)` as a ref to the enclosing type', () => {
    const refs = ctorRefs('class C { public C() : this(1) {} public C(int x) {} }');
    expect(refs.find((r) => r.name === 'C' && r.arity === '1')).toBeDefined();
  });

  it('captures `: this(...)` inside a struct', () => {
    const refs = ctorRefs('struct S { public S(int x) : this() {} public S() {} }');
    expect(refs.some((r) => r.name === 'S' && r.arity === '0')).toBe(true);
  });

  it('captures `: this(...)` inside a record', () => {
    const refs = ctorRefs('record R { public R(int x) : this() {} public R() {} }');
    expect(refs.some((r) => r.name === 'R' && r.arity === '0')).toBe(true);
  });

  it.each([
    [' : Base, IFoo', 'Base'],
    [' : IFoo', 'IFoo'],
    ['', undefined],
  ])('defers class lookup for `class C%s` until resolution', (list, qualifiedName) => {
    const refs = ctorRefs(`class C${list} { public C() : base() {} }`);
    expect(refs).toMatchObject([{ name: 'base', qualifiedName, arity: '0' }]);
  });

  it('emits no reference when the initializer is implicit', () => {
    expect(ctorRefs('class C { public C() {} }').length).toBe(0);
  });
});

it('captures primitive parameter bindings so they shadow lexical names', () => {
  const captures = emitCsharpScopeCaptures(
    'class Model { void use(int first, string second, bool third) {} }',
    'model.cs',
  );
  expect(
    captures
      .filter((capture) => capture['@type-binding.parameter'])
      .map((capture) => [capture['@type-binding.name']?.text, capture['@type-binding.type']?.text]),
  ).toEqual([
    ['first', 'int'],
    ['second', 'string'],
    ['third', 'bool'],
  ]);
});

it('records nullable constraints on their type owner and preserves the separate call signature', () => {
  const source = `partial class Mid<X, Y> where X : /* value */ unmanaged where Y : class? {
    void Accept(ref X /* nullable */ ? item, int number, params string[] labels) {}
  }`;
  const matches = emitCsharpScopeCaptures(source, 'Mid.cs');
  const owner = matches.find((m) => m['@declaration.class']);
  expect(JSON.parse(owner!['@declaration.template-constraints']!.text)).toEqual({
    partial: true,
    valueParameters: ['X'],
    referenceParameters: ['Y'],
  });
  const method = matches.find((m) => m['@declaration.method']);
  expect(method?.['@declaration.template-constraints']).toBeUndefined();
  expect(JSON.parse(method!['@declaration.parameter-types']!.text)).toEqual([
    'ref X',
    'int',
    'string[]',
    'params',
  ]);
  expect(JSON.parse(method!['@declaration.declared-parameter-types']!.text)).toEqual([
    'ref X?',
    'int',
    'string[]',
    'params',
  ]);
});

describe('C# index operands in receiver chains', () => {
  it.each([
    ['+1', 'int:1'],
    ['-2147483648', 'int:-2147483648'],
    ['-0x80000000', 'long:-2147483648'],
    ['-2147483649', 'long:-2147483649'],
    ['-9223372036854775808L', 'long:-9223372036854775808'],
    ['0xFFul', 'ulong:255'],
    ['1f', 'float:nonzero'],
    ['1e-500f', 'float:0'],
    ['0.001m', 'decimal:nonzero'],
    ['0m', 'decimal:0'],
    ['0.00000000000000000000000000001m', 'decimal'],
  ])('captures the numeric evidence carried by %s', (literal, value) => {
    const source = `class C { int Use(Rows xs) => xs[${literal}].Save(); }`;
    const call = emitCsharpScopeCaptures(source, 'index.cs').find(
      (m) => m['@reference.name']?.text === 'Save',
    );
    expect(call?.['@reference.receiver-chain']?.text).toBe('3|xs|il' + value);
  });

  it('marks a span access inside a closure only when that closure captures the span parameter', () => {
    const source = [
      'class View {',
      '  void Use(System.ReadOnlySpan<int> rows, int[] other) {',
      '    var direct = rows[0];',
      '    System.Func<int> captured = () => rows[0];',
      '    System.Func<int[], int> shadow = rows => rows[0];',
      '    int Local(int[] rows) => rows[0];',
      '    System.Func<int> different = () => other[0];',
      '    System.Func<int> rebound = () => { int[] rows = other; return rows[0]; };',
      '  }',
      '}',
    ];
    emitCsharpScopeCaptures(source.join('\n'), 'span.cs');
    expect(collectCsharpIndexerBases('span.cs')?.capturedSpanSites).toEqual({
      [`4:${source[3].indexOf('rows[0]')}`]: 'System.ReadOnlySpan<int>',
    });
  });
});

describe('emitCsharpScopeCaptures — identifier argument types', () => {
  const argTypes = (src: string, callee: string) =>
    emitCsharpScopeCaptures(src, 'C.cs')
      .filter((m) => m['@reference.name']?.text === callee)
      .map((m) => JSON.parse(m['@reference.parameter-types']?.text ?? 'null'));

  it('types identifier arguments from block locals without rescanning the block', () => {
    // Each identifier argument looks up a local of one long block. A scan of
    // the statements before every call made this quadratic: ~20s for 1,000
    // pairs against ~0.2s for the same file with literal arguments.
    const source = (pairs: number, arg: (i: number) => string) => {
      const body = Array.from(
        { length: pairs },
        (_, i) => `LogA v${i} = new LogA(); Take(${arg(i)});`,
      );
      return `class C { void M() {\n${body.join('\n')}\n} }`;
    };
    const timed = (src: string) => {
      const started = performance.now();
      const types = argTypes(src, 'Take');
      return { types, ms: performance.now() - started };
    };
    timed(source(200, (i) => `v${i}`));
    const pairs = 2000;
    const literals = timed(source(pairs, () => '5'));
    const identifiers = timed(source(pairs, (i) => `v${i}`));
    expect(identifiers.types).toHaveLength(pairs);
    expect(identifiers.types.every((t) => t[0] === 'LogA')).toBe(true);
    expect(identifiers.ms).toBeLessThan(literals.ms * 3 + 500);
  });

  it('does not see a local declared after the call', () => {
    expect(argTypes(wrap('Take(v); LogA v = new LogA();'), 'Take')).toEqual([['']]);
  });

  it('distinguishes the implicit accessor value from a member or parameter named value', () => {
    const source = `using System;
class Target {
  int value;
  int Read() => Pick(value);
  int Write(string value) => Pick(value);
  int Count { get => Pick(value); set => Pick(value); }
  string Name { init => Pick(value); }
  event Action Changed { add => Pick(value); remove => Pick(value); }
  int Pick(object input) => 1;
}`;
    expect(argTypes(source, 'Pick')).toEqual([
      [''],
      ['string'],
      [''],
      ['int'],
      ['string'],
      ['Action'],
      ['Action'],
    ]);
    // Only Read and the getter fall through to lookup of the field.
    expect(Object.values(collectExtensionFacts('C.cs')?.members.calls ?? {})).toEqual([
      [{ name: 'value' }],
      [{ name: 'value' }],
    ]);
  });
});

it('preserves a zero constant in a nested C# invocation', () => {
  emitCsharpScopeCaptures(wrap('Pick(Inner(0));'), 'C.cs');
  expect(Object.values(collectExtensionFacts('C.cs')?.members.calls ?? {})).toEqual([
    [{ name: 'Inner', args: ['int'], integers: ['0'] }],
  ]);
});

it('keeps named arguments in the C# matcher with their values in written order', () => {
  const captured = emitCsharpScopeCaptures(
    wrap('this.Call(second: "text", first: 3u);'),
    'C.cs',
  ).find((match) => match['@reference.call.member'] && match['@reference.name']?.text === 'Call');
  expect(captured).toBeDefined();
  expect(captured?.['@reference.parameter-types']).toBeUndefined();
  expect(captured?.['@reference.parameter-type-classes']).toBeUndefined();
  expect(Object.values(collectExtensionFacts('C.cs')?.calls ?? {})).toEqual([
    [
      { name: 'second', type: 'string' },
      { name: 'first', type: 'uint', integer: '3u' },
    ],
  ]);
});

it.each([
  ['this.Call(-200);', { type: 'int', integer: '-200' }],
  ['this.Call(+5);', { type: 'int', integer: '5' }],
  ['this.Call((-200));', { type: 'int', integer: '-200' }],
  ['this.Call(-(200));', { type: 'int', integer: '-200' }],
  ['this.Call(-0xC8);', { type: 'int', integer: '-200' }],
  // Direct MinValue spelling is int; parenthesized operand must stay uint→long.
  ['this.Call(-2147483648);', { type: 'int', integer: '-2147483648' }],
  ['this.Call(-(2147483648));', { type: 'long', integer: '-2147483648' }],
  ['this.Call((-2147483648));', { type: 'int', integer: '-2147483648' }],
])('records integer argument %s for constant-range ranking (#4465)', (code, expected) => {
  emitCsharpScopeCaptures(wrap(code), 'C.cs');
  const recorded = Object.values(collectExtensionFacts('C.cs')?.calls ?? {});
  expect(recorded).toHaveLength(1);
  expect(recorded[0]).toEqual([expect.objectContaining(expected)]);
});

describe('emitCsharpScopeCaptures — argument types inside properties (#4323)', () => {
  const argTypes = (src: string) =>
    emitCsharpScopeCaptures(src, 'C.cs')
      .filter((m) => m['@reference.name']?.text === 'P')
      .map((m) => JSON.parse(m['@reference.parameter-types']?.text ?? 'null'));

  it('types fields, locals, setter values and indexer parameters in accessors', () => {
    const src = `class C {
  private LogA _field = new LogA();
  public int Getter { get { return S.P(_field); } }
  public int Arrow => S.P(this._field);
  public LogA Setter { get => _field; set { S.P(value); } }
  public int this[ListB key] => S.P(key);
  public int Local { get { ListB items = new ListB(); return S.P(items); } }
}`;
    // Members bind after the enclosing type and inherited declarations are known.
    expect(argTypes(src)).toEqual([[''], [''], ['LogA'], ['ListB'], ['ListB']]);
    expect(Object.values(collectExtensionFacts('C.cs')?.members.calls ?? {})).toEqual([
      [{ name: '_field' }],
      [{ receiver: 'this', name: '_field' }],
    ]);
  });

  it('leaves value untyped outside a setter', () => {
    expect(argTypes('class C { public int X { get { return S.P(value); } } }')).toEqual([['']]);
  });
});
