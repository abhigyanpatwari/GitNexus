import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

const MODELS = `namespace App.Models
{
    public interface IPet { void Feed(); }
    public class Cat
    {
        public Cat Friend;
        public int Age;
        public Cat Next() { return this; }
        public void Speak() { }
        public void Take(int age) { }
        public static Cat Make() { return new Cat(); }
    }
    public class Dog : IPet
    {
        public int Age;
        public void Speak() { }
        public void Feed() { }
    }
    public class Box<T> { public void Speak() { } }
    public static class PetExtensions { public static void Groom(this IPet pet) { } }
}
`;

/** Method name, its parameters, its body, and the methods it calls. */
const CALLS: [string, string, string, string[]][] = [
  // Wrappers that leave the value as it is.
  ['Paren', 'Cat c', '(c).Speak();', ['Cat.Speak#0']],
  ['DoubleParen', 'Cat c', '((c)).Speak();', ['Cat.Speak#0']],
  ['Field', '', '(field).Speak();', ['Cat.Speak#0']],
  ['NewParen', '', '(new Cat()).Speak();', ['Cat.Speak#0']],
  ['Bang', 'Cat c', 'c!.Speak();', ['Cat.Speak#0']],
  ['Commented', 'Cat c', '(/* x */ c).Speak();', ['Cat.Speak#0']],
  // The cast decides the type.
  ['Cast', 'object o', '((Cat)o).Speak();', ['Cat.Speak#0']],
  ['As', 'object o', '(o as Cat).Speak();', ['Cat.Speak#0']],
  ['CastNull', 'object o', '((Cat)o)?.Speak();', ['Cat.Speak#0']],
  ['AsNull', 'object o', '(o as Cat)?.Speak();', ['Cat.Speak#0']],
  ['CastBang', 'object o', '((Cat)o)!.Speak();', ['Cat.Speak#0']],
  ['Nullable', 'object o', '((Cat?)o).Speak();', ['Cat.Speak#0']],
  ['Qualified', 'object o', '((App.Models.Cat)o).Speak();', ['Cat.Speak#0']],
  ['Global', 'object o', '((global::App.Models.Cat)o).Speak();', ['Cat.Speak#0']],
  ['QualifiedAs', 'object o', '(o as App.Models.Cat).Friend.Speak();', ['Cat.Speak#0']],
  ['QualifiedGeneric', 'object o', '((App.Models.Box<int>)o).Speak();', ['Box.Speak#0']],
  ['Alias', 'object o', '((Kitty)o).Speak();', ['Cat.Speak#0']],
  ['Generic', 'object o', '((Box<int>)o).Speak();', ['Box.Speak#0']],
  ['OtherOperand', 'Dog d', '((Cat)(object)d).Speak();', ['Cat.Speak#0']],
  ['Lines', 'object o', '((Cat)\n o)\n .Speak();', ['Cat.Speak#0']],
  ['Lambda', '', 'System.Action<object> a = o => ((Cat)o).Speak();', ['Cat.Speak#0']],
  ['Interface', 'object o', '((IPet)o).Feed();', ['Dog.Feed#0', 'IPet.Feed#0']],
  ['Extension', 'object o', '((IPet)o).Groom();', ['PetExtensions.Groom#1']],
  // Each cast types only its own expression.
  ['Two', 'object o', '((Cat)o).Speak(); ((Dog)o).Speak();', ['Cat.Speak#0', 'Dog.Speak#0']],
  ['Argument', 'object o', '((Cat)o).Take(1);', ['Cat.Take#1']],
  ['Inner', 'object o', '((Dog)((Cat)o).Next()).Speak();', ['Cat.Next#0', 'Dog.Speak#0']],
  // A longer chain that starts at a cast.
  ['Member', 'object o', '((Cat)o).Friend.Speak();', ['Cat.Speak#0']],
  ['Result', 'object o', '((Cat)o).Next().Speak();', ['Cat.Next#0', 'Cat.Speak#0']],
  ['AsChain', 'object o', '(o as Cat).Friend.Next().Speak();', ['Cat.Next#0', 'Cat.Speak#0']],
  ['ParenMember', 'object o', '(((Cat)o).Friend).Speak();', ['Cat.Speak#0']],
  ['ParenStep', 'object o', '(((Cat)o).Friend).Next().Speak();', ['Cat.Next#0', 'Cat.Speak#0']],
  ['ParenCall', 'object o', '(((Cat)o).Next()).Friend.Speak();', ['Cat.Next#0', 'Cat.Speak#0']],
  ['BangStep', 'object o', '((Cat)o).Friend!.Next().Speak();', ['Cat.Next#0', 'Cat.Speak#0']],
  [
    'TwoParens',
    'object o',
    '(((o as Cat).Friend).Friend).Next().Speak();',
    ['Cat.Next#0', 'Cat.Speak#0'],
  ],
  ['NullChain', 'object o', '(o as Cat)?.Friend?.Speak();', ['Cat.Speak#0']],
  ['Array', 'object o', '((Cat[])o)[0].Speak();', ['Cat.Speak#0']],
  // A type that is not in the repository must not fall back to the operand's.
  ['Unknown', 'Cat c', '((Missing)c).Speak();', []],
  ['UnknownAs', 'Cat c', '(c as Missing).Speak();', []],
  ['UnknownQualified', 'Cat c', '((Vendor.Missing)c).Speak();', []],
  ['UnknownChain', 'Cat c', '((Missing)c).Friend.Speak();', []],
  ['Dynamic', 'Cat c', '((dynamic)c).Speak();', []],
];

const SOURCE = `using App.Models;
using Kitty = App.Models.Cat;
namespace App
{
    public class Runner
    {
        private Cat field;
        ${CALLS.map(([name, parameters, body]) => `void ${name}(${parameters}) { ${body} }`).join('\n        ')}
        int Read(object o) { return ((Cat)o).Age; }
        void Write(object o) { ((Dog)o).Age = 1; }
        void WriteParen(Cat c) { (c).Age = 1; }
    }
}
`;

describe('C# parenthesized and cast receivers', () => {
  const result = useFixture(
    'cs-cast-receivers',
    { 'Models.cs': MODELS, 'Runner.cs': SOURCE },
    { skipGraphPhases: true },
  );

  const targets = (type: string, caller: string) =>
    getRelationships(result(), type)
      .filter(({ rel }) => rel.sourceId.startsWith(`Method:Runner.cs:Runner.${caller}#`))
      .map(({ rel }) => rel.targetId)
      .filter((id) => !id.startsWith('Class:'))
      .map((id) => id.slice(id.lastIndexOf(':') + 1))
      .sort();

  it.each(CALLS)('%s(%s) { %s }', (caller, _parameters, _body, expected) => {
    expect(targets('CALLS', caller)).toEqual(expected);
  });

  it.each([
    ['Read', 'Cat.Age'],
    ['Write', 'Dog.Age'],
    ['WriteParen', 'Cat.Age'],
  ])('%s accesses %s', (caller, field) => {
    expect(targets('ACCESSES', caller)).toEqual([field]);
  });
});
