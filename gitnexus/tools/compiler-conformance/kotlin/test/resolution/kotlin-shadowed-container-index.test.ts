/**
 * An index on a type the program declares reads that type's own `get`, not the
 * type arguments of the spelling (#4461).
 *
 * `List<User>` names `List`. When the file declares its own `List` whose
 * `operator fun get` returns `Address`, `l[0].save()` runs `Address.save`, so
 * reading `User` off the spelling would record a call the program never makes.
 * The index step therefore looks the container's type name up first: a type the
 * program declares answers with its `get` return type; a type the program does
 * not declare keeps the standard reading. A name qualified by the standard
 * library (`kotlin.collections.List`) cannot be taken over.
 */
import { expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

const source = `class User { fun save() = 1 }
class Address { fun save() = 2 }
class Cell { fun save() = 3 }
class List<T> { operator fun get(i: Int): Address = Address() }
open class Base<T> { operator fun get(i: Int): Cell = Cell() }
class DerivedList<T> : Base<T>()
class OverloadedList<T> : Base<T>() { operator fun get(i: Number): Address = Address() }
open class Overridable { open operator fun get(i: Int): Any = User() }
class OverrideList : Overridable() { override operator fun get(i: Int): Address = Address() }
class OpaqueList<T> { operator fun get(i: Int) = Address() }
fun dShadow(l: List<User>) = l[0].save()
fun dShadowOptional(l: List<User>?) = l!![0].save()
fun dShadowGeneric(l: BagList<User>) = l[0].save()
fun dShadowInherited(l: DerivedList<User>) = l[0].save()
fun moreSpecific(l: OverloadedList<User>) = l[0].save()
fun localOnly(l: OverloadedList<User>) = l[0.5].save()
fun overridden(l: OverrideList) = l[0].save()
fun dShadowInferred(l: OpaqueList<User>) = l[0].save()
fun standardReading(l: kotlin.collections.List<User>) = l[0].save()
class BagList<T>(val item: T) { operator fun get(i: Int): T = item }
`;

const result = useFixture(
  'kotlin-shadowed-container-index',
  { 'Main.kt': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('indexes a program-declared List via get, not the spelling type argument (#4461)', () => {
  const graph = result();
  const calls = getRelationships(graph, 'CALLS').filter((edge) => edge.target === 'save');
  const bySource = Object.fromEntries(
    calls.map((edge) => [edge.source, edge.rel.targetId] as const),
  );

  expect(bySource.dShadow).toBe('Method:Main.kt:Address.save#0');
  expect(bySource.dShadowOptional).toBe('Method:Main.kt:Address.save#0');
  expect(bySource.dShadowGeneric).toBe('Method:Main.kt:User.save#0');
  expect(bySource.dShadowInherited).toBe('Method:Main.kt:Cell.save#0');
  expect(bySource.moreSpecific).toBe('Method:Main.kt:Cell.save#0');
  expect(bySource.localOnly).toBe('Method:Main.kt:Address.save#0');
  expect(bySource.overridden).toBe('Method:Main.kt:Address.save#0');
  expect(bySource.dShadowInferred).toBeUndefined();
  expect(bySource.standardReading).toBe('Method:Main.kt:User.save#0');
});

const packages = useFixture(
  'kotlin-subscript-type-scope',
  {
    'library/Containers.kt': `package library
class User { fun save() = 1 }
class BagList<T>(val item: T) { operator fun get(i: Int): T = item }
class FixedList<T> { operator fun get(i: Int): User = User() }
`,
    'client/Use.kt': `package client
import library.BagList
import library.FixedList
class User { fun save() = 2 }
fun projected(l: BagList<User>) = l[0].save()
fun fixed(l: FixedList<User>) = l[0].save()
`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('resolves a substituted argument at the container use and a concrete return at its declaration', () => {
  const calls = getRelationships(packages(), 'CALLS').filter((edge) => edge.target === 'save');
  calls.sort((a, b) => a.source.localeCompare(b.source));
  expect(calls.map((edge) => [edge.source, edge.rel.targetId])).toEqual([
    ['fixed', 'Method:library/Containers.kt:User.save#0'],
    ['projected', 'Method:client/Use.kt:User.save#0'],
  ]);
});

const visibility = useFixture(
  'kotlin-index-package-visibility',
  {
    'other/Collections.kt': `package other
class Address { fun save() = 1 }
class List<T> { operator fun get(i: Int): Address = Address() }
class HashMap<K, V> { operator fun get(i: K): Address = Address() }
`,
    'client/Use.kt': `package client
class User { fun save() = 2 }
fun standard(items: List<User>) = items[0].save()
fun explicit(items: kotlin.collections.List<User>) = items[0].save()
`,
    'client/Imported.kt': `package client
import other.List
fun imported(items: List<User>) = items[0].save()
`,
    'client/Wildcard.kt': `package client
import other.*
fun wildcard(items: List<User>) = items[0].save()
fun wildcardMap(items: HashMap<Int, User>) = items[0].save()
`,
    'client/Alias.kt': `package client
import other.List as CustomList
import other.Address as Delivery
class Deliveries { operator fun get(i: Int): Delivery = Delivery() }
fun delivered(items: Deliveries) = items[0].save()
fun aliased(items: CustomList<User>) = items[0].save()
fun standardAfterAlias(items: List<User>) = items[0].save()
`,
    'other/Use.kt': `package other
import client.User
fun sibling(items: List<User>) = items[0].save()
`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('only lets a visible program type shadow the standard container', () => {
  const calls = getRelationships(visibility(), 'CALLS').filter((edge) => edge.target === 'save');
  calls.sort((a, b) => a.source.localeCompare(b.source));
  expect(calls.map((edge) => [edge.source, edge.rel.targetId])).toEqual([
    ['aliased', 'Method:other/Collections.kt:Address.save#0'],
    ['delivered', 'Method:other/Collections.kt:Address.save#0'],
    ['explicit', 'Method:client/Use.kt:User.save#0'],
    ['imported', 'Method:other/Collections.kt:Address.save#0'],
    ['sibling', 'Method:other/Collections.kt:Address.save#0'],
    ['standard', 'Method:client/Use.kt:User.save#0'],
    ['standardAfterAlias', 'Method:client/Use.kt:User.save#0'],
    ['wildcard', 'Method:client/Use.kt:User.save#0'],
    ['wildcardMap', 'Method:other/Collections.kt:Address.save#0'],
  ]);
});

const operands = useFixture(
  'kotlin-single-index-operand',
  {
    'Main.kt': `class User { fun save() {} }
class Items { operator fun get(index: Int): User = User() }
fun valid(items: Items) = items[0].save()
fun invalid(items: Items) = items["a"].save()
fun wrongType(items: Items, key: String) = items[key].save()
`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('checks even a single index operator against known literal and bound operands', () => {
  const calls = getRelationships(operands(), 'CALLS').filter((edge) => edge.target === 'save');
  expect(calls.map((edge) => edge.source)).toEqual(['valid']);
});

const withExtension = useFixture(
  'kotlin-single-index-extension',
  {
    'Main.kt': `class User { fun save() {} }
class Message { fun save() {} }
class Items { operator fun get(index: Int): User = User() }
operator fun Items.get(index: String): Message = Message()
fun member(items: Items) = items[0].save()
fun extension(items: Items) = items["a"].save()
fun bound(items: Items, key: String) = items[key].save()
`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('tries an applicable extension when the only member get rejects the operand', () => {
  const calls = getRelationships(withExtension(), 'CALLS').filter((edge) => edge.target === 'save');
  calls.sort((a, b) => a.source.localeCompare(b.source));
  expect(calls.map((edge) => [edge.source, edge.rel.targetId])).toEqual([
    ['bound', 'Method:Main.kt:Message.save#0'],
    ['extension', 'Method:Main.kt:Message.save#0'],
    ['member', 'Method:Main.kt:User.save#0'],
  ]);
});

const customKeys = useFixture(
  'kotlin-class-index-operand',
  {
    'keys/Token.kt': `package keys
class Token
`,
    'store/Items.kt': `package store
import keys.Token as Key
class User { fun save() {} }
class Message { fun save() {} }
class Single { operator fun get(index: Key): User = User() }
class Items {
    operator fun get(index: Key): User = User()
    operator fun get(index: String): Message = Message()
}
class Shelf
operator fun Shelf.get(index: Key): User = User()
`,
    'client/Use.kt': `package client
import keys.Token
import store.Single
import store.Items
import store.Shelf
import store.get
fun single(items: Single, key: Token) = items[key].save()
fun overloaded(items: Items, key: Token) = items[key].save()
fun stringKey(items: Items) = items["name"].save()
fun extension(items: Shelf, key: Token) = items[key].save()
`,
    'client/Other.kt': `package client
import store.Single
class Key
fun wrongType(items: Single, key: Key) = items[key].save()
`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('compares index classifiers in the operand and operator declaration scopes', () => {
  const calls = getRelationships(customKeys(), 'CALLS').filter((edge) => edge.target === 'save');
  calls.sort((a, b) => a.source.localeCompare(b.source));
  expect(calls.map((edge) => [edge.source, edge.rel.targetId])).toEqual([
    ['extension', 'Method:store/Items.kt:User.save#0'],
    ['overloaded', 'Method:store/Items.kt:User.save#0'],
    ['single', 'Method:store/Items.kt:User.save#0'],
    ['stringKey', 'Method:store/Items.kt:Message.save#0'],
  ]);
});
