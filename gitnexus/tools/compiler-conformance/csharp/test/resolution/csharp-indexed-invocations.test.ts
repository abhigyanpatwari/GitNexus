import {
  expect,
  it,
  getRelationships,
  getResolutionOutcomes,
  useFixture,
} from '../../../support/fixtures.js';

const source = `using System;
class User {
    public int Marker = 1;
    public global::System.Action Run = () => {};
    public Func<int> Handler = () => 1;
    public Func<string,int> Written = value => value.Length;
    public int Save() => 1;
    public int Optional(int x = 1) => x;
    public int Many(params int[] xs) => xs.Length;
}
class App {
    static int WrongArity(User[] v) => v[0].Save("x");
    static int WrongFieldArity(User[] v) => v[0].Handler("x");
    static void WrongActionArity(User[] v) => v[0].Run(1);
    static void ValidAction(User[] v) => v[0].Run();
    static int Utf8Method(User[] v) => v[0].Save("x"u8);
    static int Utf8Field(User[] v) => v[0].Handler("x"u8);
    static int WrongNoncallable(User[] v) => v[0].Marker();
    static int ValidInvoke(User[] v) => v[0].Handler();
    static int ValidSave(User[] v) => v[0].Save();
    static int ValidWritten(User[] v) => v[0].Written("x");
    static int ValidRead(User[] v) => v[0].Marker;
    static int ValidOptional(User[] v) => v[0].Optional();
    static int ValidParams(User[] v) => v[0].Many(1,2);
}
namespace Other {
  delegate int Func<T>(string text);
  class Entry { public Func<int> Handler = text => text.Length; }
  class Uses { static int Shadowed(Entry[] v) => v[0].Handler("x"); }
}
`;
const fixture = useFixture(
  'csharp-indexed-invocations',
  { 'App.cs': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);
const inheritedFixture = useFixture(
  'csharp-indexed-invocations-inherited',
  {
    'App.cs': `using System;
class Parent { public int Touch(string x) => x.Length; }
class User : Parent { public int Marker = 1; public Func<int> Handler = () => 1; public int Touch() => 3; }
class Queries {
    static int DynamicArgument(User[] xs, dynamic x) => xs[0].Touch(x);
    static int DynamicDelegate(User[] xs, dynamic x) => xs[0].Handler(x);
    static int Inherited(User[] xs) => xs[0].Touch("abc");
    static int NamedBase(User[] xs) => xs[0].Touch(x: "abc");
    static int Utf8Base(User[] xs) => xs[0].Touch("abc"u8);
    static int Extra(User[] xs) => xs[0].Missing("abc");
}
static class Extras { public static int Missing(this User user, string x) => x.Length; }
class Plain { public int Marker = 1; public int Touch() => 5; }
static class PlainMethods {
    public static int Marker(this Plain x, string text) => text.Length;
    public static int Touch(this Plain x, string text) => text.Length;
}
class More {
    static int ExtendedField(Plain[] xs) => xs[0].Marker("abc");
    static int ExtendedMethod(Plain[] xs) => xs[0].Touch("abc");
    static int NamedExtension(Plain[] xs) => xs[0].Touch(text: "abc");
    static int DynamicWithoutBase(Plain[] xs,dynamic x) => xs[0].Touch(x);
}
`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('checks the selected member when the C# array index is valid', () => {
  const graph = fixture();
  const calls = getRelationships(graph, 'CALLS');
  const linked = (caller: string, name: string) =>
    calls.some((edge) => edge.source === caller && edge.target === name);
  for (const [caller, name] of [
    ['WrongArity', 'Save'],
    ['WrongFieldArity', 'Handler'],
    ['WrongActionArity', 'Run'],
    ['WrongNoncallable', 'Marker'],
  ])
    expect.soft(linked(caller, name), caller).toBe(false);
  for (const [caller, name] of [
    ['ValidInvoke', 'Handler'],
    ['ValidAction', 'Run'],
    ['ValidSave', 'Save'],
    ['ValidWritten', 'Written'],
    ['ValidOptional', 'Optional'],
    ['ValidParams', 'Many'],
    ['Shadowed', 'Handler'],
  ])
    expect.soft(linked(caller, name), caller).toBe(true);
  expect(
    calls.some(
      (edge) => edge.source === 'Shadowed' && edge.rel.targetId === 'Property:App.cs:Entry.Handler',
    ),
  ).toBe(true);
  expect(
    getRelationships(graph, 'ACCESSES').some(
      (edge) => edge.source === 'ValidRead' && edge.target === 'Marker',
    ),
  ).toBe(true);
});

it('keeps the indexed member as evidence when a UTF-8 literal cannot bind', () => {
  for (const [result, caller, target, reason] of [
    [fixture(), 'App.Utf8Method', 'Method:App.cs:User.Save#0', 'overload-inapplicable'],
    [fixture(), 'App.Utf8Field', 'Property:App.cs:User.Handler', 'overload-inapplicable'],
    [inheritedFixture(), 'Queries.Utf8Base', 'Method:App.cs:User.Touch#0', 'overload-unknown'],
  ] as const) {
    const callerId = 'Method:App.cs:' + caller + '#1';
    const outcomes = getResolutionOutcomes(result);
    expect.soft(outcomes, caller).toContainEqual(
      expect.objectContaining({
        kind: 'suppressed',
        callerId,
        reason,
        candidateGraphIds: [target],
      }),
    );
  }
});

it('excludes the inapplicable instance member when C# considers a base or extension method', () => {
  const calls = getRelationships(inheritedFixture(), 'CALLS');
  for (const [caller, compilerTarget] of [
    ['Inherited', 'Method:App.cs:Parent.Touch#1'],
    ['NamedBase', 'Method:App.cs:Parent.Touch#1'],
    ['Extra', 'Method:App.cs:Extras.Missing#2'],
    ['ExtendedField', 'Method:App.cs:PlainMethods.Marker#2'],
    ['ExtendedMethod', 'Method:App.cs:PlainMethods.Touch#2'],
    ['NamedExtension', 'Method:App.cs:PlainMethods.Touch#2'],
  ]) {
    const targets = calls.filter((edge) => edge.source === caller).map((edge) => edge.rel.targetId);
    expect.soft(targets, caller).toEqual([compilerTarget]);
  }
  for (const caller of ['DynamicArgument', 'DynamicDelegate', 'DynamicWithoutBase']) {
    expect
      .soft(
        calls.filter((edge) => edge.source === caller),
        caller,
      )
      .toHaveLength(0);
  }
});
