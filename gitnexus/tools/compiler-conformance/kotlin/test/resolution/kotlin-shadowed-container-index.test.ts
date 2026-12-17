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
class List<T> { operator fun get(i: Int): Address = Address() }
fun dShadow(l: List<User>) = l[0].save()
fun dShadowOptional(l: List<User>?) = l!![0].save()
fun standardReading(l: kotlin.collections.List<User>) = l[0].save()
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
  expect(bySource.standardReading).toBe('Method:Main.kt:User.save#0');
});
