import fs from 'node:fs';
import path from 'node:path';
import {
  describe,
  expect,
  it,
  FIXTURES,
  getRelationships,
  useFixture,
} from '../../../support/fixtures.js';

const directory = path.resolve(FIXTURES, '../csharp-ordinary-applicability');
const fixture = (name: string) => fs.readFileSync(path.join(directory, name + '.cs'), 'utf8');

describe('C# ordinary method applicability', () => {
  const valid = useFixture('csharp-ordinary-positive', {
    'Targets.cs': fixture('Targets'),
    'Valid.cs': fixture('Valid'),
    'Lookups.cs': fixture('LookupValid'),
  });
  const invalid = useFixture('csharp-ordinary-negative', {
    'Targets.cs': fixture('Targets'),
    'Invalid.cs': fixture('Invalid'),
    'Lookups.cs': fixture('LookupInvalid'),
  });

  it('resolves protected interface calls from a derived interface and refuses them through the base interface in an implementing class', () => {
    const calls = (result: ReturnType<typeof valid>, caller: string) =>
      getRelationships(result, 'CALLS')
        .filter((edge) => edge.source === caller && edge.target === 'ProtectedMember')
        .map((edge) => edge.rel.targetId);
    expect(calls(valid(), 'LegalProtected')).toEqual([
      'Method:Targets.cs:IProtectedSource.ProtectedMember#0',
    ]);
    expect(calls(invalid(), 'IllegalProtected')).toEqual([]);
  });

  it.each(['ReadThroughBase', 'WrongReceiver', 'HiddenGetter'])(
    '%s cannot select an overload from an inaccessible member',
    (caller) => {
      const calls = getRelationships(invalid(), 'CALLS').filter(
        (edge) => edge.source === caller && edge.target === 'Pick',
      );
      expect(calls).toEqual([]);
    },
  );

  it.each([
    ['InheritedProperty', 'Pick', 'int'],
    ['HiddenProperty', 'Pick', 'string'],
    ['EnumArgument', 'Shade', 'Choice'],
    ['ValueHidesEnum', 'Shade', 'string'],
  ])('%s selects the overload of the visible member type', (caller, method, parameter) => {
    const calls = getRelationships(valid(), 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === method,
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual([
      `Method:Targets.cs:ReviewPicks.${method}#1~${parameter}`,
    ]);
  });

  it.each([
    ['MinimumInt', 'TakeInt', 'ReviewArguments.TakeInt#1'],
    ['MinimumLong', 'TakeLong', 'ReviewArguments.TakeLong#1'],
    ['Reordered', 'Named', 'ReviewArguments.Named#2'],
    ['StaticConstructor', 'Reference', 'Receiver.Reference#1'],
    ['NullableClass', 'Label', 'ReviewGeneric.Label#0'],
  ])('%s reaches the declared overload', (caller, name, method) => {
    const edges = getRelationships(valid(), 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === name,
    );
    expect(edges.map((edge) => edge.rel.targetId)).toEqual(['Method:Targets.cs:' + method]);
  });

  it('refuses a value argument for a nullable reference constraint', () => {
    expect(
      getRelationships(invalid(), 'CALLS').filter(
        (edge) => edge.source === 'ValueConstraint' && edge.target === 'Label',
      ),
    ).toEqual([]);
  });

  it.each([
    ['GoodBox', 'Any#1'],
    ['GoodName', 'Any#1'],
    ['GoodInferred', 'Inferred#1'],
    ['GoodReference', 'Reference#1'],
    ['GoodStructure', 'Structure#1'],
    ['GoodBase', 'BaseOnly#1'],
    ['GoodInterface', 'Tag#1'],
    ['GoodString', 'Select#1'],
    ['GoodPair', 'Select#2'],
    ['GoodArray', 'Consume'],
    ['GoodEmpty', 'Consume'],
    ['GoodPrefix', 'Required'],
    ['Cast', 'BaseOnly#1'],
    ['NarrowCast', 'Structure#1'],
    ['ConstLocal', 'Structure#1'],
    ['EnumMember', 'Structure#1'],
    ['Array', 'Reference#1'],
    ['GoodNullable', 'Inferred#1'],
    ['NativeCast', 'Numbers'],
    ['NullableBox', 'Any#1'],
    ['CheckedCast', 'Structure#1'],
    ['DefaultInt', 'Structure#1'],
    ['DefaultObject', 'Reference#1'],
    ['Minus', 'Structure#1'],
    ['MixedNamed', 'Select#2'],
  ])('%s reaches the applicable declaration', (caller, target) => {
    const calls = getRelationships(valid(), 'CALLS').filter((edge) => edge.source === caller);
    const expected = ['Method:Targets.cs:Receiver.' + target];
    if (caller === 'Cast') expected.push('Class:Targets.cs:Derived');
    expect(calls.map((edge) => edge.rel.targetId)).toEqual(expect.arrayContaining(expected));
    expect(calls).toHaveLength(expected.length);
  });

  it.each([
    ['ConstantField', 'Narrow#1'],
    ['LongField', 'LongOnly#1'],
    ['NullableElements', 'Covariant#1'],
    ['ReadInstance', 'InstanceValue#0'],
    ['FrameworkException', 'ExceptionOnly#1'],
  ])('%s binds through its declared type and enclosing instance', (caller, target) => {
    const edges = getRelationships(valid(), 'CALLS').filter((edge) => edge.source === caller);
    expect(edges.map((edge) => edge.rel.targetId)).toEqual([
      'Method:Targets.cs:ReviewCalls.' + target,
    ]);
  });

  it.each([
    ['BadStruct', 'EmptyValue'],
    ['ReadStatic', 'InstanceValue'],
    ['UnrelatedException', 'ExceptionOnly'],
  ])('%s declines an invalid call', (caller, name) => {
    const edges = getRelationships(invalid(), 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === name,
    );
    expect(edges).toEqual([]);
  });

  it('binds an applicable private instance method on another partial declaration', () => {
    const calls = getRelationships(valid(), 'CALLS').filter(
      (edge) => edge.source === 'GoodPartial',
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual([
      'Method:Targets.cs:PartialCalls.Across#1',
    ]);
  });

  it('preserves the invocation inside a method with a native-named type parameter', () => {
    const calls = getRelationships(valid(), 'CALLS').filter(
      (edge) => edge.source === 'NativeDeclaration',
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual(['Method:Targets.cs:Receiver.Select#2']);
  });

  it('uses the declared class named dynamic for a value of that class', () => {
    const calls = getRelationships(valid(), 'CALLS').filter(
      (edge) => edge.source === 'ClaimedDynamic',
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual(['Method:Lookups.cs:Decl.Custom#1']);
  });

  it.each([
    ['ClaimedDynamic', 'Custom'],
    ['CastShadow', 'Numbers'],
    ['CastUnescaped', 'Numbers'],
    ['ShadowEnum', 'Structure'],
    ['ShadowStruct', 'Reference'],
    ['BadArrayInitializer', 'Reference'],
    ['BadConstructor', 'BaseOnly'],
    ['BadConstructor', 'Derived'],
    ['BadNullable', 'Structure'],
    ['Overflow', 'Structure'],
    ['ObjectConstraint', 'Structure'],
    ['BadRef', 'Any'],
    ['BadName', 'Any'],
    ['BadBox', 'Any'],
    ['BadInferred', 'Inferred'],
    ['NoInference', 'Inferred'],
    ['BadReference', 'Reference'],
    ['BadStructure', 'Structure'],
    ['BadBase', 'BaseOnly'],
    ['BadInterface', 'Tag'],
    ['BadNumber', 'Select'],
    ['BadArity', 'Select'],
    ['BadElement', 'Consume'],
    ['BadArray', 'Consume'],
    ['MissingPrefix', 'Required'],
    ['BadPartial', 'Across'],
  ])('%s records a refusal for the rejected call', (caller, name) => {
    const result = invalid();
    const calls = getRelationships(result, 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === name,
    );
    expect(calls).toEqual([]);
    const outcomes = result.resolutionOutcomes?.filter(
      (o) => o.kind === 'suppressed' && o.name === name && o.callerId?.includes('.' + caller + '#'),
    );
    expect(outcomes).toEqual([expect.objectContaining({ reason: expect.any(String) })]);
  });
});

describe('C# explicit method type arguments', () => {
  const valid = useFixture('csharp-ExplicitValid', { 'Generic.cs': fixture('ExplicitValid') });
  const invalid = useFixture('csharp-ExplicitInvalid', {
    'Generic.cs': fixture('ExplicitInvalid'),
  });

  it.each([
    ['Self', 'BaseGeneric.Mark'],
    ['Peer', 'BaseGeneric.Mark'],
    ['Conditional', 'BaseGeneric.Mark'],
    ['Qualified', 'GenericCalls.Static'],
  ])('%s resolves a receiver with proven type arguments', (caller, target) => {
    const calls = getRelationships(valid(), 'CALLS').filter((edge) => edge.source === caller);
    expect(calls.map((edge) => edge.rel.targetId)).toEqual([`Method:Generic.cs:${target}#1`]);
    expect(
      valid().resolutionOutcomes?.filter(
        (outcome) =>
          outcome.kind === 'suppressed' && outcome.callerId?.includes('.' + caller + '#'),
      ),
    ).toEqual([]);
  });

  // Bare and base-qualified calls remain unproven, even though Roslyn
  // accepts them. The other three calls fail overload resolution.
  it.each([
    ['Bare', valid, 'csharp-explicit-type-arguments'],
    ['Base', valid, 'csharp-argument-conversion-unproven'],
    ['Constraint', invalid, 'csharp-explicit-type-arguments'],
    ['Arity', invalid, 'csharp-explicit-method-type-arguments'],
    ['NonGeneric', invalid, 'csharp-explicit-method-type-arguments'],
  ] as const)('%s retains its refusal reason', (caller, result, detail) => {
    const calls = getRelationships(result(), 'CALLS').filter((edge) => edge.source === caller);
    expect(calls).toEqual([]);
    const outcomes = result().resolutionOutcomes?.filter(
      (outcome) => outcome.kind === 'suppressed' && outcome.callerId?.includes('.' + caller + '#'),
    );
    expect(outcomes).toEqual([expect.objectContaining({ reason: 'overload-unknown', detail })]);
  });
});

describe('C# bare receivers without a source declaration', () => {
  const valid = useFixture('csharp-framework-receiver', { 'Factory.cs': fixture('Framework') });
  const invalid = useFixture('csharp-missing-receiver', {
    'Factory.cs': fixture('FrameworkInvalid'),
  });
  it.each([
    ['CreateInstance', valid],
    ['MissingMethod', invalid],
  ] as const)('%s has a recorded receiver refusal', (name, result) => {
    expect(getRelationships(result(), 'CALLS').filter((edge) => edge.target === name)).toEqual([]);
    expect(result().resolutionOutcomes?.filter((outcome) => outcome.name === name)).toEqual([
      expect.objectContaining({
        kind: 'suppressed',
        reason: 'receiver-unresolved',
        siteKind: 'call',
        name,
      }),
    ]);
  });
  it('keeps the call to the indexed factory', () => {
    const calls = getRelationships(valid(), 'CALLS').filter((edge) => edge.source === 'Local');
    expect(calls.map((edge) => edge.rel.targetId)).toEqual(['Method:Factory.cs:Factory.Make#0']);
  });
});

describe('C# receiver failures with a same-name source method', () => {
  const valid = useFixture('csharp-framework-homonym', {
    'Collisions.cs': fixture('FrameworkNames'),
  });
  const invalid = useFixture('csharp-missing-homonym', {
    'Collisions.cs': fixture('FrameworkNamesInvalid'),
  });

  it.each([
    ['Reflection', 'CreateInstance', 'FrameworkNames', valid],
    ['Unknown', 'MissingMethod', 'FrameworkNamesInvalid', invalid],
  ] as const)(
    '%s records the unbound receiver at its own invocation',
    (caller, name, source, get) => {
      const result = get();
      expect(getRelationships(result, 'CALLS').filter((edge) => edge.source === caller)).toEqual(
        [],
      );
      const line =
        fixture(source)
          .split('\n')
          .findIndex((text) => text.includes(' ' + caller + '(')) + 1;
      const matches = result.resolutionOutcomes?.filter(
        (outcome) =>
          'range' in outcome && outcome.name === name && outcome.range.startLine === line,
      );
      expect(matches).toEqual([
        expect.objectContaining({ kind: 'suppressed', reason: 'receiver-unresolved' }),
      ]);
    },
  );

  it('keeps the call on the known receiver with the same method name', () => {
    const calls = getRelationships(invalid(), 'CALLS').filter((edge) => edge.source === 'Known');
    expect(calls.map((edge) => edge.rel.targetId)).toEqual([
      'Method:Collisions.cs:Decoy.MissingMethod#0',
    ]);
  });
});

describe('C# typeof argument identity', () => {
  const valid = useFixture('csharp-typeof-overloads', {
    'Types.cs': fixture('TypeObjects'),
    'Other.cs': fixture('TypeObjectDeclarations'),
  });
  const invalid = useFixture('csharp-typeof-rejected', {
    'Types.cs': fixture('TypeObjectsInvalid'),
    'Other.cs': fixture('TypeObjectDeclarations'),
  });
  const collisions = useFixture('csharp-typeof-framework-peer', {
    'Collisions.cs': fixture('FrameworkNames'),
  });

  it.each([
    ['Source', 'Describe'],
    ['Builtin', 'ViaAlias'],
    ['Open', 'Global'],
    ['Boxed', 'Box'],
    ['ExternalFile', 'Describe'],
    ['Assembly', 'Global'],
  ])('%s reaches the parameter that accepts a type object', (caller, target) => {
    const calls = getRelationships(valid(), 'CALLS').filter((edge) => edge.source === caller);
    expect(calls.map((edge) => edge.rel.targetId)).toEqual([`Method:Types.cs:Report.${target}#1`]);
  });

  it('preserves the source CreateInstance overload beside the framework call', () => {
    const calls = getRelationships(collisions(), 'CALLS').filter(
      (edge) => edge.source === 'Source',
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual([
      'Method:Collisions.cs:Factory.CreateInstance#1',
    ]);
  });

  it.each(['Shadow', 'Missing', 'BareGeneric', 'Late', 'NullableReference', 'FileOnly'])(
    '%s keeps its compiler-negative invocation unresolved',
    (caller) => {
      const result = invalid();
      expect(getRelationships(result, 'CALLS').filter((edge) => edge.source === caller)).toEqual(
        [],
      );
      expect(
        result.resolutionOutcomes?.filter(
          (outcome) =>
            outcome.kind === 'suppressed' && outcome.callerId?.includes('.' + caller + '#'),
        ),
      ).toHaveLength(1);
    },
  );
});

describe('C# unqualified calls across partial declarations', () => {
  const members = fixture('PartialMembers');
  const valid = useFixture('csharp-partial-free-calls', {
    'Definition.cs': members,
    'Calls.cs': fixture('PartialFree'),
  });
  const invalid = useFixture('csharp-partial-free-rejected', {
    'Definition.cs': members,
    'Calls.cs': fixture('PartialFreeInvalid'),
  });

  it.each(['Nested', 'Explicit'])(
    '%s reaches the method on the other partial declaration',
    (caller) => {
      const calls = getRelationships(valid(), 'CALLS').filter(
        (edge) => edge.source === caller && edge.target === 'Part',
      );
      expect(calls.map((edge) => edge.rel.targetId)).toEqual([
        'Method:Definition.cs:PartialHost.Part#0',
      ]);
    },
  );
  it('keeps the lexically nearer local function', () => {
    const calls = getRelationships(valid(), 'CALLS').filter(
      (edge) => edge.source === 'Local' && edge.target === 'Part',
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual([
      expect.stringMatching(/^Function:Calls[.]cs:PartialHost[.]Local[.]Part@/u),
    ]);
  });
  it.each(['NoInstance', 'BadThis', 'Missing'])('%s refuses the invalid partial call', (caller) => {
    const result = invalid();
    expect(
      getRelationships(result, 'CALLS').filter(
        (edge) => edge.source === caller && edge.target === 'Part',
      ),
    ).toEqual([]);
    const line =
      fixture('PartialFreeInvalid')
        .split('\n')
        .findIndex((text) => text.includes(' ' + caller + '(')) + 1;
    const failures = result.resolutionOutcomes?.filter(
      (item) =>
        item.kind === 'suppressed' && item.name === 'Part' && item.range?.startLine === line,
    );
    expect(failures).toHaveLength(1);
  });
});

describe('C# enum arguments from const locals', () => {
  const valid = useFixture('csharp-enum-zero', { 'Calls.cs': fixture('EnumZero') });
  const invalid = useFixture('csharp-enum-invalid', { 'Calls.cs': fixture('EnumInvalid') });

  it('accepts a zero-valued int constant', () => {
    const calls = getRelationships(valid(), 'CALLS').filter((edge) => edge.source === 'Valid');
    expect(calls.map((edge) => edge.rel.targetId)).toEqual(['Method:Calls.cs:EnumCalls.Pick#1']);
  });

  it('refuses an invalid initializer without aborting indexing', () => {
    const result = invalid();
    const calls = getRelationships(result, 'CALLS').filter((edge) => edge.source === 'Invalid');
    expect(calls).toEqual([]);
    expect(result.resolutionOutcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: 'suppressed', name: 'Pick', reason: expect.any(String) }),
      ]),
    );
  });
});

describe('C# receiver and argument identities across files', () => {
  const result = useFixture('csharp-binding-identities', {
    'Types.cs': fixture('BindingTypes'),
    'Calls.cs': fixture('BindingCalls'),
    'Rejected.cs': fixture('BindingRejected'),
  });
  function targets(caller: string, method: string) {
    return getRelationships(result(), 'CALLS')
      .filter((edge) => edge.source === caller && edge.target === method)
      .map((edge) => edge.rel.targetId);
  }

  it.each([
    ['Alias', 'ViaAlias', 'Types.cs:Receiver.ViaAlias#0'],
    ['Implicit', 'Take', 'Types.cs:Receiver.Take#1'],
    ['Derived', 'Put', 'Types.cs:Box.Put#1'],
    ['Implemented', 'Put', 'Types.cs:Box.Put#1'],
    ['ClassBound', 'Bound', 'Types.cs:Methods.Bound#2'],
    ['Covariant', 'Matrix', 'Types.cs:Receiver.Matrix#1'],
    ['Query', 'Pick', 'Calls.cs:Calls.Pick#1~string'],
    ['After', 'Pick', 'Calls.cs:Calls.Pick#1~string'],
  ])('%s reaches the compiler-selected declaration', (caller, name, target) => {
    expect(targets(caller, name)).toEqual(['Method:' + target]);
  });

  it('checks applicability of implicit and explicit constructors across all parts', () => {
    expect(targets('DefaultPiece', 'Piece')).toHaveLength(1);
    expect(targets('WithArgument', 'Explicit')).toEqual([
      'Constructor:Types.cs:Explicit.Explicit#1',
    ]);
    expect(targets('Missing', 'Explicit')).toEqual([]);
    expect(targets('Extra', 'Piece')).toEqual([]);
  });

  it('checks types and names against a constructor declared on another part', () => {
    expect(targets('WrongArgument', 'Explicit')).toEqual([]);
    expect(targets('WrongLabel', 'Explicit')).toEqual([]);
    expect(targets('NamedArgument', 'Explicit')).toEqual([
      'Constructor:Types.cs:Explicit.Explicit#1',
    ]);
  });

  it.each(['Item', 'Token'])('checks the implicit constructor of record %s', (name) => {
    expect(targets('Bad' + name, name)).toEqual([]);
    expect(targets('Make' + name, name)).toHaveLength(1);
  });

  it('rejects a value argument under a reference type constraint', () => {
    expect(targets('WrongConstraint', 'Bound')).toEqual([]);
  });
});

describe('C# members of a constructed receiver', () => {
  const valid = useFixture('csharp-constructed-member', {
    'Box.cs': fixture('ConstructedTypes'),
    'Calls.cs': fixture('ConstructedCalls'),
  });
  const invalid = useFixture('csharp-constructed-member-negative', {
    'Box.cs': fixture('ConstructedTypes'),
    'Calls.cs': fixture('ConstructedInvalid'),
  });
  it.each(['Field', 'Local', 'Parameter', 'Qualified', 'Shadow', 'Ordinary'])(
    '%s uses the type arguments of the declared receiver',
    (caller) => {
      const calls = getRelationships(valid(), 'CALLS').filter((edge) => edge.source === caller);
      const member = caller === 'Ordinary' ? 'Ordinary' : 'Pick';
      expect(calls.map((edge) => edge.rel.targetId)).toEqual([`Method:Box.cs:Box.${member}#1`]);
    },
  );
  it.each(['OmittedIn', 'ExplicitIn', 'ReadonlyIn', 'OpenIn', 'RefIn'])(
    '%s binds the constructed readonly parameter',
    (caller) => {
      const calls = getRelationships(valid(), 'CALLS').filter((edge) => edge.source === caller);
      expect(calls.map((edge) => edge.rel.targetId)).toEqual(['Method:Box.cs:Box.Inspect#1']);
    },
  );
  it.each([
    ['Field', 'Pick'],
    ['Local', 'Pick'],
    ['Parameter', 'Pick'],
    ['Qualified', 'Pick'],
    ['Shadow', 'Pick'],
    ['NoImport', 'Ordinary'],
    ['OtherIn', 'Inspect'],
    ['WrongMode', 'Inspect'],
    ['InvalidStorage', 'Inspect'],
  ])('%s records the rejected invocation', (caller, name) => {
    const result = invalid();
    const calls = getRelationships(result, 'CALLS').filter((edge) => edge.source === caller);
    expect(calls.map((edge) => edge.rel.targetId)).toEqual(
      caller === 'InvalidStorage' ? ['Class:Box.cs:User'] : [],
    );
    expect(result.resolutionOutcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'suppressed',
          name,
          callerId: expect.stringContaining('.' + caller + '#'),
        }),
      ]),
    );
  });
});

describe('C# lexical type arguments and receiver constraints', () => {
  const valid = useFixture('csharp-constructed-constraints', {
    'Types.cs': fixture('ConstructedConstraints'),
    'Calls.cs': fixture('ConstructedConstraintsValid'),
  });
  const invalid = useFixture('csharp-constructed-constraints-negative', {
    'Types.cs': fixture('ConstructedConstraints'),
    'Calls.cs': fixture('ConstructedConstraintsInvalid'),
  });
  it.each([
    ['Number', 'Store'],
    ['Qualified', 'Store'],
    ['Alias', 'Store'],
    ['Default', 'Store'],
    ['Null', 'Store'],
    ['Reference', 'ReferenceStore'],
    ['Value', 'ValueStore'],
  ])('%s binds the applicable constructed declaration', (caller, owner) => {
    const calls = getRelationships(valid(), 'CALLS').filter((edge) => edge.source === caller);
    expect(calls.map((edge) => edge.rel.targetId)).toEqual([`Method:Types.cs:${owner}.Put#1`]);
  });
  it.each(['Qualified', 'Alias', 'Name', 'Mode', 'Reference', 'Value'])(
    '%s refuses a different type, invalid argument or unsatisfied receiver constraint',
    (caller) => {
      const result = invalid();
      expect(getRelationships(result, 'CALLS').filter((edge) => edge.source === caller)).toEqual(
        [],
      );
      expect(result.resolutionOutcomes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'suppressed',
            name: 'Put',
            callerId: expect.stringContaining('.' + caller + '#'),
          }),
        ]),
      );
    },
  );
});

describe('C# constructed receivers with unmanaged and unproved bounds', () => {
  const project = useFixture('csharp-unmanaged-receivers', {
    'Calls.cs': `public struct Managed { public string Text; }
public class Native<T> where T : unmanaged { public void Ping() {} }
public class NoDefault { public NoDefault(int value) {} }
public class Creator<T> where T : new() { public void Build() {} }
public class Calls {
  public void Primitive(Native<int> x) => x.Ping();
  public void Generic<U>(Native<U> x) where U : unmanaged => x.Ping();
  public void Reference(Native<string> x) => x.Ping();
  public void Nullable(Native<int?> x) => x.Ping();
  public void WithReferences(Native<Managed> x) => x.Ping();
  public void Constructor(Creator<NoDefault> x) => x.Build();
}`,
  });
  it.each(['Primitive', 'Generic'])(
    'resolves %s with evidence for the unmanaged bound',
    (caller) => {
      const calls = getRelationships(project(), 'CALLS').filter((edge) => edge.source === caller);
      expect(calls.map((edge) => edge.rel.targetId)).toEqual(['Method:Calls.cs:Native.Ping#0']);
    },
  );
  it.each(['Reference', 'Nullable', 'WithReferences', 'Constructor'])(
    'does not accept a violated or unverified constraint in %s',
    (caller) => {
      const result = project();
      expect(getRelationships(result, 'CALLS').filter((edge) => edge.source === caller)).toEqual(
        [],
      );
      expect(result.resolutionOutcomes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            detail: 'csharp-constructed-type-constraint',
            callerId: expect.stringContaining('.' + caller + '#'),
          }),
        ]),
      );
    },
  );
});

describe('C# members of a receiver with a class constraint', () => {
  const valid = useFixture('csharp-valid-receiver-constraint', {
    'Types.cs': fixture('ReceiverConstraint'),
    'Calls.cs': fixture('ReceiverConstraintAccepted'),
  });
  const invalid = useFixture('csharp-invalid-receiver-constraint', {
    'Types.cs': fixture('ReceiverConstraint'),
    'Calls.cs': fixture('ReceiverConstraintRejected'),
  });
  function expectConstraintRefusal(caller: string, name: string) {
    const result = invalid();
    expect(getRelationships(result, 'CALLS').filter((edge) => edge.source === caller)).toEqual([]);
    expect(result.resolutionOutcomes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'suppressed',
          name,
          detail: 'csharp-constructed-type-constraint',
          callerId: expect.stringContaining('.' + caller + '#'),
        }),
      ]),
    );
  }
  it.each([
    ['Zero', 'Zero', 'Method:Types.cs:Store.Zero#0'],
    ['Escaped', 'Zero', 'Method:Types.cs:Store.Zero#0'],
    ['Pair', 'Pair', 'Method:Types.cs:Store.Pair#2'],
    ['Infer', 'Infer', 'Method:Types.cs:Store.Infer#1'],
    ['Select', 'Select', 'Method:Types.cs:Store.Select#1~int'],
    ['Field', 'Field', 'Property:Types.cs:Store.Field'],
    ['OwnField', 'Zero', 'Method:Types.cs:Store.Zero#0'],
  ])('%s checks the receiver before member selection', (caller, name, target) => {
    const calls = getRelationships(valid(), 'CALLS').filter((edge) => edge.source === caller);
    expect(calls.map((edge) => edge.rel.targetId)).toEqual([target]);
    expectConstraintRefusal(caller, name);
  });
  it('rejects the final method when an intermediate receiver violates its type constraint', () => {
    expectConstraintRefusal('ThroughInvalid', 'Zero');
  });
  it('checks both constraints on a reference type implementing the interface', () => {
    const calls = getRelationships(valid(), 'CALLS').filter((edge) => edge.source === 'Accept');
    expect(calls.map((edge) => edge.rel.targetId)).toEqual(['Method:Types.cs:TaggedBox.Use#1']);
  });

  it('rejects a reference type missing the required interface', () => {
    expectConstraintRefusal('Reject', 'Use');
  });
  it('rejects an extension invocation on the invalid receiver', () => {
    expectConstraintRefusal('Extension', 'Ext');
  });
});

describe('C# caller type parameters on a constructed receiver', () => {
  const valid = useFixture('csharp-open-parameter', {
    'Check.cs': fixture('OpenParameter'),
  });
  const invalid = useFixture('csharp-open-parameter-negative', {
    'Check.cs': fixture('OpenParameter'),
    'Rejected.cs': fixture('OpenParameterRejected'),
  });

  it.each([
    'Method',
    'Named',
    'FromClass',
    'Default',
    'Shadow',
    'WithClass',
    'WithStruct',
    'NullReference',
  ])('%s binds the parameter in its declaration scope', (caller) => {
    const calls = getRelationships(valid(), 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === 'Put',
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual(['Method:Check.cs:Check.Put#1']);
  });

  it.each([
    ['ConstrainedRef', 'RefOnly'],
    ['ConstrainedValue', 'ValueOnly'],
  ])('%s satisfies the bound on the receiver declaration', (caller, owner) => {
    const calls = getRelationships(valid(), 'CALLS').filter(
      (edge) => edge.source === caller && edge.target === 'Put',
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual([`Method:Check.cs:${owner}.Put#1`]);
  });

  it.each(['Different', 'Shadow', 'Name', 'Mode', 'Null', 'Number', 'Unproven', 'NullValue'])(
    'records a refusal for %s on the rejected receiver call',
    (caller) => {
      const result = invalid();
      const id = 'Method:Rejected.cs:Rejected.' + caller + '#';
      expect(
        getRelationships(result, 'CALLS').filter((edge) => edge.rel.sourceId.startsWith(id)),
      ).toEqual([]);
      expect(result.resolutionOutcomes).toContainEqual(
        expect.objectContaining({
          kind: 'suppressed',
          name: 'Put',
          callerId: expect.stringContaining(id),
        }),
      );
    },
  );
});

describe('C# constructed receivers reached through members', () => {
  const valid = useFixture('csharp-folded-receivers', {
    'Chain.cs': fixture('FoldedReceiver'),
    'Paths.cs': fixture('FoldedPaths'),
  });
  const negativeSource = fixture('FoldedReceiverRejected');
  const negativePaths = fixture('FoldedPathsRejected');
  const invalid = useFixture('csharp-folded-receivers-negative', {
    'Chain.cs': fixture('FoldedReceiver'),
    'Paths.cs': fixture('FoldedPaths'),
    'Rejected.cs': negativeSource,
    'PathRejected.cs': negativePaths,
  });

  it.each([
    ['Chain.cs', 'Self'],
    ['Chain.cs', 'Parameter'],
    ['Chain.cs', 'Deep'],
    ['Chain.cs', 'Qualified'],
    ['Chain.cs', 'Shadow'],
    ['Paths.cs', 'Open'],
    ['Paths.cs', 'Closed'],
    ['Paths.cs', 'Inherited'],
    ['Paths.cs', 'Method'],
    ['Paths.cs', 'Mixed'],
    ['Paths.cs', 'Argument'],
    ['Paths.cs', 'Repeated'],
  ])('%s %s binds the last member in its declaration scope', (file, caller) => {
    const calls = getRelationships(valid(), 'CALLS').filter(
      (edge) =>
        edge.rel.sourceId.startsWith('Method:' + file + ':Calls.' + caller + '#') &&
        edge.target === 'Put',
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual(['Method:' + file + ':Check.Put#1']);
  });

  it('uses the static property when the value and its type have the same simple name', () => {
    const calls = getRelationships(invalid(), 'CALLS').filter(
      (edge) =>
        edge.rel.sourceId.startsWith('Method:Rejected.cs:Rejected.Shadow#') &&
        edge.target === 'Put',
    );
    expect(calls.map((edge) => edge.rel.targetId)).toEqual(['Method:Chain.cs:Check.Put#1']);
  });

  it.each([
    ['Rejected.cs', 'Wrong'],
    ['Rejected.cs', 'Name'],
    ['Rejected.cs', 'Mode'],
    ['Rejected.cs', 'Hidden'],
    ['Rejected.cs', 'Static'],
    ['Rejected.cs', 'InstanceMember'],
    ['Rejected.cs', 'StaticThis'],
    ['Rejected.cs', 'DifferentShadow'],
    ['Rejected.cs', 'BadRoot'],
    ['Rejected.cs', 'Missing'],
    ['PathRejected.cs', 'Wrong'],
    ['PathRejected.cs', 'Different'],
    ['PathRejected.cs', 'Inherited'],
    ['PathRejected.cs', 'MissingArg'],
    ['PathRejected.cs', 'WrongFirst'],
    ['PathRejected.cs', 'WrongSecond'],
    ['PathRejected.cs', 'BadFactory'],
  ])('%s %s records a refusal at the outer invocation', (file, caller) => {
    const result = invalid();
    const source = file === 'Rejected.cs' ? negativeSource : negativePaths;
    const startLine =
      source
        .split('\n')
        .findIndex(
          (line) => line.includes(' ' + caller + '(') || line.includes(' ' + caller + '<'),
        ) + 1;
    expect(startLine).toBeGreaterThan(0);
    expect(
      getRelationships(result, 'CALLS').filter(
        (edge) =>
          edge.rel.sourceId.startsWith('Method:' + file + ':Rejected.' + caller + '#') &&
          edge.target === 'Put',
      ),
    ).toEqual([]);
    expect(result.resolutionOutcomes).toContainEqual(
      expect.objectContaining({
        kind: 'suppressed',
        siteKind: 'call',
        filePath: file,
        name: 'Put',
        reason: expect.any(String),
        range: expect.objectContaining({ startLine }),
      }),
    );
  });
});
