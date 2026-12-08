import { describe, expect, it } from 'vitest';
import { emitTsScopeCaptures } from '../../../../src/core/ingestion/languages/typescript/captures.js';
import { emitJsScopeCaptures } from '../../../../src/core/ingestion/languages/javascript/captures.js';

function typeBindings(matches: ReturnType<typeof emitTsScopeCaptures>) {
  return matches
    .filter((m) => m['@type-binding.name'] && m['@type-binding.type'])
    .map((m) => ({
      name: m['@type-binding.name']?.text ?? '',
      type: m['@type-binding.type']?.text ?? '',
      parameter: m['@type-binding.parameter'] !== undefined,
      destructured: m['@type-binding.destructured'] !== undefined,
      constructor: m['@type-binding.constructor'] !== undefined,
    }));
}

describe('TS destructured parameter capture synthesis', () => {
  it('emits carrier + destructured bindings for named and nested TS parameters', () => {
    const src = `
      function f({ address }: User, { profile: { city } }: Outer) {}
    `;
    const bindings = typeBindings(emitTsScopeCaptures(src, 'sample.ts'));
    expect(bindings).toContainEqual({
      name: '__destruct_param_:0',
      type: 'User',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: 'address',
      type: '__destruct_param_:0.address',
      parameter: true,
      destructured: true,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: '__destruct_param_:1',
      type: 'Outer',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: 'city',
      type: '__destruct_param_:1.profile.city',
      parameter: true,
      destructured: true,
      constructor: false,
    });
  });

  it('caps recursive object_pattern nesting cleanly at depth 6', () => {
    const src = `
      function deep({ l1: { l2: { l3: { l4: { l5: { l6: { tooDeep } } } } } } }: Root) {}
      function ok({ l1: { l2: { l3: { l4: { l5: { okLeaf } } } } } }: Root) {}
    `;
    const bindings = typeBindings(emitTsScopeCaptures(src, 'sample.ts'));
    expect(bindings.some((b) => b.name === 'tooDeep')).toBe(false);
    expect(bindings.some((b) => b.name === 'okLeaf')).toBe(true);
  });

  it('ignores container/utility/intersection/unknown types and refuses a nullable carrier while accepting Readonly<T> and parenthesized types', () => {
    const src = `
      interface User { address: string; d: number; prop: number; }
      interface Profile { address: string; }
      interface A { a: number; }
      interface B { b: number; }
      declare const user: { a: number };
      function arr({ address }: User[]) {}
      function prom({ address }: Promise<User>) {}
      function setWrap({ address }: ReadonlySet<User>) {}
      function util({ address }: Partial<User>) {}
      function inter({ address }: A & B) {}
      function unk({ address }: unknown) {}
      function nonIdent({ a }: typeof user, { b }: keyof User, { c }: User['prop'], { d }: (User)) {}
      function nullable({ address }: User | null) {}
      function wrapped({ address }: Readonly<Profile>) {}
    `;
    const bindings = typeBindings(emitTsScopeCaptures(src, 'sample.ts'));
    expect(bindings.some((b) => ['a', 'b', 'c'].includes(b.name))).toBe(false);
    expect(bindings.filter((b) => b.name === 'address')).toHaveLength(1);
    expect(bindings.some((b) => b.name === 'd')).toBe(true);
    expect(bindings).toContainEqual({
      name: '__destruct_param_:0',
      type: 'User',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: '__destruct_param_:1',
      type: 'Profile',
      parameter: true,
      destructured: false,
      constructor: false,
    });
  });

  it('binds inline object_type members, nested object types, intermediate carriers, and ignores uninformative members', () => {
    const src = `
      function f({
        profile,
        nested: { deep },
        holder: { item },
        ignoredObj,
        ignoredAny,
        missingField,
      }: {
        profile: Profile;
        nested: { deep: DeepType };
        holder: Holder;
        ignoredObj: { inner: string };
        ignoredAny: any;
      }) {}
    `;
    const bindings = typeBindings(emitTsScopeCaptures(src, 'sample.ts'));
    expect(bindings).toContainEqual({
      name: 'profile',
      type: 'Profile',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: 'deep',
      type: 'DeepType',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: '__destruct_param_:0',
      type: 'Holder',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: 'item',
      type: '__destruct_param_:0.item',
      parameter: true,
      destructured: true,
      constructor: false,
    });
    expect(bindings.some((b) => b.name === 'ignoredObj' || b.name === 'ignoredAny')).toBe(false);
    expect(bindings.some((b) => b.name === 'missingField')).toBe(false);
  });

  it('synthesizes constructor defaults while keeping explicit types and non-new defaults unaffected', () => {
    const src = `
      class Alpha {}
      namespace ns { export class Beta {} }
      class Gamma {}
      class ExplicitType {}
      class Shadowed extends ExplicitType {}
      class OuterCtor { z = true; }
      function makeThing() { return 1; }
      function innerDefaults({
        a = new Alpha(),
        b: renamedB = new ns.Beta(),
        c: parenC = (new Gamma()),
        ignored = makeThing(),
      }) {}
      function typedDefault({
        typed: typedVal = new Shadowed(),
      }: { typed?: ExplicitType }) {}

      function outerDefault({ z } = (new OuterCtor())) {}
    `;
    const bindings = typeBindings(emitTsScopeCaptures(src, 'sample.ts'));
    expect(bindings).toContainEqual({
      name: 'a',
      type: 'Alpha',
      parameter: true,
      destructured: false,
      constructor: true,
    });
    expect(bindings).toContainEqual({
      name: 'renamedB',
      type: 'ns.Beta',
      parameter: true,
      destructured: false,
      constructor: true,
    });
    expect(bindings).toContainEqual({
      name: 'parenC',
      type: 'Gamma',
      parameter: true,
      destructured: false,
      constructor: true,
    });
    expect(bindings.some((b) => b.name === 'ignored')).toBe(false);
    expect(bindings).toContainEqual({
      name: 'typedVal',
      type: 'ExplicitType',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: '__destruct_param_:0',
      type: 'OuterCtor',
      parameter: true,
      destructured: false,
      constructor: true,
    });
    expect(bindings).toContainEqual({
      name: 'z',
      type: '__destruct_param_:0.z',
      parameter: true,
      destructured: true,
      constructor: false,
    });
  });
});

describe('JS JSDoc & default destructured parameter capture synthesis', () => {
  it('rejects malformed balanced JSDoc braces (`}}}`) and uninformative `{Object}` carriers', () => {
    const src = `
      /** @param {{ address: Address }}} opts */
      function bad({ address }) {}

      /**
       * @param {Object} opts
       * @param {Address} opts.address
       */
      function good({ address }) {}
    `;
    const bindings = typeBindings(emitJsScopeCaptures(src, 'sample.js'));
    expect(bindings.filter((b) => b.type === 'Object')).toEqual([]);
    expect(bindings.filter((b) => b.name === 'address')).toEqual([
      {
        name: 'address',
        type: 'Address',
        parameter: true,
        destructured: false,
        constructor: false,
      },
    ]);
  });

  it('parses JSDoc inline records (including generics, callbacks, semicolons) and rejects broken records', () => {
    const src = `
      /**
       * @param {{ user: User; profile: { address: Address }, map?: Map<string, Entry>, cb: (x: Arg) => Ret }} opts
       */
      const handler = ({ user, profile: { address }, cb }) => {};

      /** @param {{ broken: Foo<Bar }} opts */
      function unclosedAngle({ broken }) {}

      /** @param {{ badEntry }} opts */
      function missingColon({ badEntry }) {}
    `;
    const bindings = typeBindings(emitJsScopeCaptures(src, 'sample.js'));
    expect(bindings).toContainEqual({
      name: 'user',
      type: 'User',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: 'address',
      type: 'Address',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings.some((b) => b.name === 'broken' || b.name === 'badEntry')).toBe(false);
  });

  it('binds documented object paths, ordinary parameters and same-name properties', () => {
    const src = `
      class Profile { city = 1; }
      class FallbackAddr {}
      class Extra {}
      class User { user = new Extra(); }
      /**
       * @param {number} id
       * @param {Object} opts
       * @param {Profile} opts.profile
       * @param {FallbackAddr} [opts.fallback]
       */
      function mixed(id = 1, { profile: { city }, fallback = new FallbackAddr() }) {}

      /** @param {Extra} orphan */
      function noDestructure(orphan) {}

      /** @param {User} user */
      function workaround({ user }) {}
    `;
    const bindings = typeBindings(emitJsScopeCaptures(src, 'sample.js'));
    expect(bindings).toContainEqual({
      name: 'id',
      type: 'number',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: 'city',
      type: bindings.find((b) => b.type === 'Profile')?.name + '.city',
      parameter: true,
      destructured: true,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: 'fallback',
      type: 'FallbackAddr',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: 'orphan',
      type: 'Extra',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: 'user',
      type: bindings.find((b) => b.type === 'User')?.name + '.user',
      parameter: true,
      destructured: true,
      constructor: false,
    });
  });

  it('allocates unique carrier indices across nested closures and default params', () => {
    const src = `
      /** @param {User} opts */
      function outer({ address }) {
        const inner = ({ street } = new StreetHolder()) => {};
      }
    `;
    const bindings = typeBindings(emitJsScopeCaptures(src, 'sample.js'));
    const carriers = bindings.filter((b) => b.name.startsWith('__destruct_param_'));
    expect(new Set(carriers.map((c) => c.name)).size).toBe(2);
    expect(carriers[1].constructor).toBe(true);
  });

  it('supports Unicode JSDoc parameter paths and record keys while rejecting boundary-broken tokens', () => {
    const src = `
      class Address {}
      class Profile {}
      class Dish {}
      /**
       * @param {Object} opts
       * @param {Address} opts.café
       * @param {Profile} [opts.naïve={}]
       * @param {{ rösti: Dish }} dishOpts
       */
      function unicodeOk({ café, naïve = new Profile() }, { rösti }) {}

      /**
       * @param {Address} opts.caf-bar
       * @param {Address} [opts.unclosed
       */
      function malformedPath({ caf, unclosed }) {}
    `;
    const bindings = typeBindings(emitJsScopeCaptures(src, 'sample.js'));
    expect(bindings).toContainEqual({
      name: 'café',
      type: 'Address',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: 'naïve',
      type: 'Profile',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: 'rösti',
      type: 'Dish',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings.some((b) => b.name === 'caf' || b.name === 'unclosed')).toBe(false);
  });

  it('preserves tuple siblings and declared fields with constructor defaults', () => {
    const src = `
      class Foo {}
      class Bar {}
      class Label {}
      class User {}
      class Fallback extends User {}
      class Extra {}
      /** @param {{ pair: [Foo, Bar], label: Label }} opts */
      function withTuple({ pair, label }) {}

      /** @param {{user: User, extra?: Extra}} user */
      function workaroundDefault({ user = new Fallback(), extra = new Extra() }) {}
    `;
    const bindings = typeBindings(emitJsScopeCaptures(src, 'sample.js'));
    expect(bindings).toContainEqual({
      name: 'label',
      type: 'Label',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings.some((b) => b.name === 'pair')).toBe(false);
    expect(bindings.filter((b) => b.name === 'user')).toEqual([
      {
        name: 'user',
        type: 'User',
        parameter: true,
        destructured: false,
        constructor: false,
      },
    ]);
    expect(bindings).toContainEqual({
      name: 'extra',
      type: 'Extra',
      parameter: true,
      destructured: false,
      constructor: false,
    });
  });

  it('ignores delimiters inside quoted JSDoc string-literal types without binding literal names', () => {
    const src = `
      /**
       * @param {{ mode: "a,b", semi: 'x;y', brace: "a}b", esc: "p\\"q,r", opt: "k" | null, address: Address }} opts
       */
      function quotedOk({ mode, semi, brace, esc, opt, address }) {}

      /** @param {{ bad: "unclosed, ignored: Address }} opts */
      function quotedUnclosed({ bad, ignored }) {}
    `;
    const bindings = typeBindings(emitJsScopeCaptures(src, 'sample.js'));
    expect(bindings).toContainEqual({
      name: 'address',
      type: 'Address',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(
      bindings.some((b) =>
        ['mode', 'semi', 'brace', 'esc', 'opt', 'bad', 'ignored'].includes(b.name),
      ),
    ).toBe(false);
  });

  it('guards omitted or misaligned JSDoc param tags, parameter comments, nested generic arrows, and Object workarounds', () => {
    const src = `
      class SecondOptions { a = 1; }
      class WrongId {}
      class Address {}
      class Target {}
      class Foo {}
      class Bar {}
      /** @template A, B */ class Pair {}
      class User {}
      /** @param {SecondOptions} secondOptions */
      function omittedFirst({ a }, { b }) {}

      /** @param {WrongId} misnamed */
      function misalignedPlain(id, { c }) {}

      /**
       * @param {Object} opts
       * @param {Address} opts.addr
       */
      function withComment(/* leading comment */ { addr }) {}

      /** @param {{ cb: Pair<() => Foo, Bar>, target: Target }} opts */
      function genericArrow({ cb, target }) {}

      /** @param {Object} objUser */
      function objectWorkaround({ objUser = new User() }) {}
    `;
    const bindings = typeBindings(emitJsScopeCaptures(src, 'sample.js'));
    expect(bindings.some((b) => ['b', 'c', 'cb', 'misnamed'].includes(b.name))).toBe(false);
    expect(bindings).toContainEqual(
      expect.objectContaining({
        name: 'a',
        type: bindings.find((b) => b.type === 'SecondOptions')?.name + '.a',
      }),
    );
    expect(bindings).toContainEqual({
      name: 'addr',
      type: 'Address',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings).toContainEqual({
      name: 'target',
      type: 'Target',
      parameter: true,
      destructured: false,
      constructor: false,
    });
    expect(bindings.some((b) => b.name === 'objUser')).toBe(false);
  });
});
