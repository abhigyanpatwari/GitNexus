import {
  describe,
  expect,
  it,
  getRelationships,
  getResolutionOutcomes,
  useFixture,
} from '../../../support/fixtures.js';

const source = `package shadow
class A { fun mark(): String = "A" }
class B { fun mark(): String = "B" }
fun choose(i: Int): A = A()
fun choose(s: String): B = B()
fun overloaded(flag: Boolean): String {
    val value = if (flag) choose(1) else choose(2)
    return value.mark()
}
fun otherOverload(flag: Boolean): String {
    val value = if (flag) choose("x") else choose("y")
    return value.mark()
}
fun branchLocal(p: A, flag: Boolean): String {
    val q = if (flag) { val p = B(); p } else { val p = B(); p }
    return q.mark() + p.mark()
}
fun branchFinal(p: A, flag: Boolean): String {
    val q = when { flag -> { val p = B(); val v = p; v }; else -> { val p = B(); p } }
    return q.mark() + p.mark()
}
fun repeatedLoop(p: A, values: List<B>): String {
    var s = ""
    for (p in values) { s += p.mark() }
    for (p in values) { s += p.mark() }
    return s + p.mark()
}
fun unknownLocal(p: A, xs: List<B>): String {
    val p = xs[0]
    return p.mark()
}
fun choose(n: Long): B = B()
fun longOverload(flag: Boolean): String {
    val value = if (flag) choose(1L) else choose(2L)
    return value.mark()
}
fun branchUnknown(p: A, xs: List<B>, flag: Boolean): String {
    val q = if (flag) { val p = xs[0]; p } else { val p = xs[1]; p }
    return q.mark()
}
fun scopedValues(xs: List<A>, ys: List<B>, flag: Boolean): String {
    var output = ""
    if (flag) {
        val xs = ys
        for (x in xs) output += x.mark()
        xs.forEach { y -> output += y.mark() }
    }
    for (x in xs) output += x.mark()
    xs.forEach { y -> output += y.mark() }
    return output
}
`;

// Running the fixture on the JVM gives the same overloads and branch-local
// owners for both flags. Two calls on one line must also be in the right order.
describe('Kotlin conditional locals', () => {
  const read = useFixture('kotlin-conditional-locals', { 'Shadow.kt': source });
  const targets = (caller: string) => {
    const callerId = 'Function:Shadow.kt:' + caller;
    expect(read().graph.getNode(callerId)).toBeDefined();
    return getRelationships(read(), 'CALLS')
      .filter(({ rel, target }) => rel.sourceId === callerId && target === 'mark')
      .map(({ rel }) => {
        const [line, col] = rel.id.split(':').slice(-4, -2).map(Number);
        return { line, col, target: rel.targetId };
      })
      .sort((a, b) => a.line - b.line || a.col - b.col);
  };

  it.each([
    ['overloaded#1~Boolean', ['A']],
    ['otherOverload#1~Boolean', ['B']],
    ['longOverload#1~Boolean', ['B']],
    ['branchLocal#2~A,Boolean', ['B', 'A']],
    ['branchFinal#2~A,Boolean', ['B', 'A']],
    ['repeatedLoop#2~A,List', ['B', 'B', 'A']],
    ['scopedValues#3~List,List,Boolean', ['B', 'B', 'A', 'A']],
  ] as const)('resolves the owner at each mark call in %s', (caller, expected) => {
    const rows = source.split('\n');
    const name = caller.split('#', 1)[0];
    const first = rows.findIndex((line) => line.startsWith('fun ' + name + '('));
    expect(first).toBeGreaterThan(0);
    const sites = [];
    for (let i = first + 1; i < rows.length && rows[i] !== '}'; i++) {
      for (const m of rows[i].matchAll(/\b\w+\.mark\(\)/g))
        sites.push({ line: i + 1, col: m.index });
    }
    expect(sites).toHaveLength(expected.length);
    expect(targets(caller)).toEqual(
      sites.map((site, index) => ({
        ...site,
        target: 'Method:Shadow.kt:' + expected[index] + '.mark#0',
      })),
    );
  });

  it('never inherits the hidden parameter through an unknown branch-local value', () => {
    expect(targets('branchUnknown#3~A,List,Boolean').map(({ target }) => target)).not.toContain(
      'Method:Shadow.kt:A.mark#0',
    );
  });

  it('records why an untyped local took precedence over the parameter', () => {
    const line = source.split('\n').findIndex((text) => text.trim() === 'return p.mark()') + 1;
    expect(targets('unknownLocal#2~A,List')).toEqual([]);
    expect(getResolutionOutcomes(read())).toContainEqual(
      expect.objectContaining({
        filePath: 'Shadow.kt',
        kind: 'suppressed',
        reason: 'receiver-type-unresolved',
        declineDetail: 'untyped-binder',
        name: 'mark',
        siteKind: 'call',
        range: expect.objectContaining({ startLine: line, startCol: 11 }),
      }),
    );
  });
});
