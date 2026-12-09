import { it } from 'vitest';
import { assertIndexOperands } from './assert-index-operands.js';
import { useFixture } from './helpers.js';

const source = `import java.util.*;
class User { int save() { return 7; } }
class Keys {
  static int validCast(User[] xs, long k) { return xs[(int) k].save(); }
  static int wrongCast(User[] xs, int k) { return xs[(long) k].save(); }
  static int wrongNested(User[][] xs) { return xs[0][(boolean) true].save(); }
  static int wrongArray(User[] xs) { return xs[new int[0]].save(); }
  static int wrongString(User[] xs) { return xs[new String()].save(); }
  static int goodCall(User[] xs) { return xs[good()].save(); }
  static int good() { return 0; }
  static int wrongCall(User[] xs) { return xs[(boolean) bad()].save(); }
  static boolean bad() { return false; }
  static int validHex(User[] xs) { return xs[0xfeed].save(); }
  static int wrongRange(User[] xs) { return xs[0x100000000].save(); }
  static int wrongLambda(User[] xs) { return xs[() -> 0].save(); }
  static int rightBox(User[] xs, Integer k) { return xs[k].save(); }
  static int rightNeg(User[] xs) { return xs[-1].save(); }
  static int wrongLong(User[] xs) { return xs[(1L)].save(); }
}
`;
const result = useFixture(
  'java-index-expressions',
  { 'Keys.java': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);

it('requires an int-promotable expression for Java array element calls', () => {
  assertIndexOperands(result(), 'Keys.java', source, [
    'goodCall',
    'rightBox',
    'rightNeg',
    'validCast',
    'validHex',
  ]);
});
