import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
const source = `class User { fun save() = 1 }
class Other { fun save() = 2 }
class Key
enum class Mode { A }
class Bag<V>(val item:V) { operator fun get(k:Key):V = item }
class Generic<K,V>(val item:V) { operator fun get(k:K):V = item }
fun wrongBag(xs:Bag<User>) = xs[0].save()
fun <K> wrongGeneric(xs:Map<K,User>) = xs[0]!!.save()
fun <K> wrongKey(xs:List<User>, key:K) = xs[key].save()
fun wrongCustomGeneric(xs:Generic<Key,User>) = xs[true].save()
fun wrongEnumNull(xs:Map<Mode,User>) = xs[null]!!.save()
fun wrongClassEnum(xs:Map<Key,User>) = xs[Mode.A]!!.save()
fun goodBag(xs:Bag<User>) = xs[Key()].save()
fun <K> goodGeneric(xs:Map<K,User>, key:K) = xs[key]!!.save()
fun goodMode(xs:Map<Mode,User>) = xs[Mode.A]!!.save()
fun goodNullable(xs:Map<Mode?,User>) = xs[null]!!.save()
fun <K> narrowed(xs:List<User>, key:K) = if (key is Int) xs[key].save() else 0
fun <K> wrongListKey(xs:List<User>, k:K) = xs[k].save()
`;
const result = useFixture(
  'kotlin-declared-index-operators',
  { 'Keys.kt': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('checks declared operator parameters and preserves matching generic and narrowed arguments', () => {
  const graph = result();
  const calls = getRelationships(graph, 'CALLS').filter((e) => e.target === 'save');
  for (const name of [
    'wrongBag',
    'wrongGeneric',
    'wrongKey',
    'wrongCustomGeneric',
    'wrongEnumNull',
    'wrongClassEnum',
    'wrongListKey',
  ]) {
    expect(
      calls.some((e) => e.source === name),
      name,
    ).toBe(false);
    const line = source.split('\n').findIndex((s) => s.includes(' ' + name + '(')) + 1;
    expect(
      graph.resolutionOutcomes?.some(
        (o) => o.kind === 'suppressed' && o.name === 'save' && o.range.startLine === line,
      ),
      name,
    ).toBe(true);
  }
  for (const name of ['goodBag', 'goodGeneric', 'goodMode', 'goodNullable', 'narrowed'])
    expect(
      calls.some((e) => e.source === name),
      name,
    ).toBe(true);
});
