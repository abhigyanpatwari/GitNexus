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
