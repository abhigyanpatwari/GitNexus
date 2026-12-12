import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
const source = `class User { fun save()=1 }
class Other { fun save()=2 }
enum class Kind { ONE }
class Key
fun textKey() = "x"
class Holder<K>(val field:Map<K,User>) { fun result():Map<K,User> = field }
fun wrongClosure(xs:List<User>) = run { xs[Kind.ONE].save() }
fun wrongShadow(outer:List<User>) = run { val xs:List<User> = outer; xs[textKey()].save() }
fun wrongEscaped(xs:Map<Int,User>, \`n\`:Int)=xs[\`n\`.\`toLong\`()]!!.save()
fun goodEscaped(xs:Map<Long,User>, \`n\`:Int)=xs[\`n\`.\`toLong\`()]!!.save()
fun wrongEnum(xs:Map<Kind,User>) = xs[Key()]!!.save()
fun <K> wrongReturn(h:Holder<K>) = h.result()[0]!!.save()
fun goodClosure(xs:List<User>) = run { xs[0].save() }
fun goodShadow(xs:List<User>) = run { val textKey = { 0 }; xs[textKey()].save() }
fun goodEnum(xs:Map<Kind,User>) = xs[Kind.ONE]!!.save()
fun <K> goodReturn(h:Holder<K>, k:K) = h.result()[k]!!.save()
fun <K> goodConcreteReturn(h:Holder<Int>) = h.result()[0]!!.save()
`;
const fixture = useFixture(
  'kotlin-lexical-index',
  { 'Matrix.kt': source },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('checks operands through run blocks and returned maps at their declaration sites', () => {
  const graph = fixture();
  const calls = getRelationships(graph, 'CALLS').filter((edge) => edge.target === 'save');
  for (const name of ['wrongEscaped', 'wrongClosure', 'wrongShadow', 'wrongEnum', 'wrongReturn']) {
    expect(
      calls.some((edge) => edge.source === name),
      name,
    ).toBe(false);
    const line = source.split('\n').findIndex((s) => s.includes(' ' + name + '(')) + 1;
    expect(
      graph.resolutionOutcomes?.some(
        (outcome) =>
          outcome.kind === 'suppressed' &&
          outcome.name === 'save' &&
          outcome.range.startLine === line,
      ),
      name,
    ).toBe(true);
  }
  for (const name of [
    'goodEscaped',
    'goodClosure',
    'goodShadow',
    'goodEnum',
    'goodReturn',
    'goodConcreteReturn',
  ])
    expect(
      calls.some((edge) => edge.source === name),
      name,
    ).toBe(true);
});

const customRun = useFixture(
  'kotlin-custom-run-index',
  {
    'Scope.kt': `package custom
class User { fun save() = 1 }
class Other { fun save() = 2 }
fun textKey() = "x"
class Receiver { fun textKey()=0 }
fun <R> run(action:Receiver.()->R):R = Receiver().action()
fun rightCustom(xs:List<User>)=run {xs[textKey()].save()}
`,
  },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('keeps index operands supplied by the receiver of a user-declared run', () => {
  expect(
    getRelationships(customRun(), 'CALLS').some(
      (e) => e.source === 'rightCustom' && e.target === 'save',
    ),
  ).toBe(true);
});
