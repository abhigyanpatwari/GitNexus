import { it, useFixture } from '../../../support/fixtures.js';
import { assertIndexOperands } from '../../../../../test/helpers/assert-index-operands.js';

const source = `import java.time.*
class User { fun save() = 7 }
class Other { fun save() = 9 }
fun valid(xs: List<User>) = xs[0].save()
fun promoted(xs: List<User>, k: Byte) = xs[+k].save()
fun wrongBool(xs: List<User>) = xs[false].save()
fun wrongParen(xs: List<User>) = xs[(false)].save()
fun wrongLong(xs: List<User>) = xs[2147483648].save()
fun wrongMap(xs: Map<Byte,User>) = xs[128]!!.save()
fun goodByte(xs: Map<Byte,User>) = xs[127]!!.save()
fun wrongNegative(xs: Map<Byte,User>) = xs[-129]!!.save()
fun goodNegative(xs: Map<Byte,User>) = xs[-128]!!.save()
fun wrongUByte(xs: Map<UByte,User>) = xs[0x100u]!!.save()
fun goodUByte(xs: Map<UByte,User>) = xs[0xffu]!!.save()
fun goodNull(xs: Map<Nothing?,User>) = xs[null]!!.save()
fun wrongNothingNumber(xs: Map<Nothing?,User>) = xs[1]!!.save()
fun wrongNothingString(xs: Map<kotlin.Nothing?,User>) = xs["s"]!!.save()
fun goodProjectedNull(xs: Map<Nothing,User>) = xs[null]!!.save()
fun wrongLambda(xs: List<User>) = xs[{ 0 }].save()
fun wrongNested(xs: List<List<User>>) = xs[0][true].save()
`;
const result = useFixture(
  'kotlin-index-expressions',
  { 'Keys.kt': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('checks Kotlin index literals against the declared key type and range', () => {
  assertIndexOperands(result(), 'Keys.kt', source, [
    'goodByte',
    'goodNegative',
    'goodNull',
    'goodProjectedNull',
    'goodUByte',
    'promoted',
    'valid',
  ]);
});
