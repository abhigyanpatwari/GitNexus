import { it, useFixture } from '../../../support/fixtures.js';
import { assertIndexOperands } from '../../../../../test/helpers/assert-index-operands.js';

const source = `class User { fun save() = 7 }
class Other { fun save() = 9 }
enum class Kind { ONE }
open class Base
class Key : Base()
fun indexValue() = 0
const val K0 = 0
fun wrongPair(xs: Pair<User,User>) = xs[0].save()
fun wrongReference(xs: List<User>) = xs[::indexValue].save()
fun wrongConstructor(xs: List<User>) = xs[Key()].save()
fun wrongEnum(xs: Array<User>) = xs[Kind.ONE].save()
fun wrongByte(xs: List<User>, n: Int) = xs[n.toByte()].save()
fun wrongMapKey(xs: Map<Key,User>) = xs[1]!!.save()
fun wrongIntEnum(xs: Map<Int,User>) = xs[Kind.ONE]!!.save()
fun wrongEnumMap(xs: Map<Kind,User>) = xs["x"]!!.save()
fun wrongConstant(xs: Map<Byte,User>) = xs[K0]!!.save()
fun wrongCall(xs: Map<String,User>) = xs[indexValue()]!!.save()
fun goodConstant(xs: Array<User>) = xs[K0].save()
fun goodCall(xs: List<User>) = xs[indexValue()].save()
fun goodEnum(xs: Map<Kind,User>) = xs[Kind.ONE]!!.save()
fun goodKey(xs: Map<Base,User>) = xs[Key()]!!.save()
fun goodByte(xs: Map<Byte,User>, n: Int) = xs[n.toByte()]!!.save()
`;
const result = useFixture(
  'kotlin-index-member-keys',
  { 'Keys.kt': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('uses Kotlin declarations and the standard collection key without losing subtype-compatible keys', () => {
  assertIndexOperands(result(), 'Keys.kt', source, [
    'goodByte',
    'goodCall',
    'goodConstant',
    'goodEnum',
    'goodKey',
  ]);
});
