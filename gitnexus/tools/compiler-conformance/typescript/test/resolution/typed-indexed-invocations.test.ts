import { describe, expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';

const source = `class User {
  marker = 1;
  handler = () => this.marker;
  written: (x: string) => number = () => 2;
  optional(x?: number) { return x ?? 3; }
  rest(...xs: number[]) { return xs.length; }
  save() { return this.marker; }
  pair(left: User, right: { id: number, name: string }) { return left.marker + right.id; }
  get reader() { return (x: number) => x; }
  get nestedReader() { return (fn: (...values: number[]) => number) => fn(1); }
  get tupleReader() { return ([first, ...rest]: number[]) => first + rest.length; }
  get typedReader(): (x: number) => number { return x => x; }
  get value() { return 1; }
}
class Augmented { save() { return 4; } }
interface Augmented { save(value: string): number; }
function validMerged(v: Augmented[]) { return v[0].save('x'); }
function wrongArity(v: User[]) { return v[0].save('x'); }
function wrongFieldArity(v: User[]) { return v[0].handler('x'); }
function wrongMixedSpread(v: User[], empty: []) { return v[0].save('x', ...empty); }
function wrongNonemptySpread(v: User[], one: [number]) { return v[0].save(...one); }
function wrongObjectSpread(v: User[], one: [User]) { return v[0].pair(...one); }
function wrongObjectCount(v: User[], pair: [User, User]) { return v[0].save(...pair); }
function wrongReader(v: User[]) { return v[0].reader(7, 8); }
function missingReaderArg(v: User[]) { return v[0].reader(); }
function wrongEmptyReader(v: User[]) { return v[0].reader(...[] as const); }
function wrongSpareReader(v: User[]) { return v[0].reader(...([1, 2] as const)); }
function wrongSparseReader(v: User[]) { return v[0].reader(...[1, ,] as const); }
function wrongNestedReader(v: User[], fn: () => number) { return v[0].nestedReader(fn, fn); }
function wrongTupleReader(v: User[]) { return v[0].tupleReader([1], [2]); }
function wrongGetter(v: User[]) { return v[0].value(); }
function wrongNoncallable(v: User[]) { return v[0].marker(); }
function validInvoke(v: User[]) { return v[0].handler(); }
function validSave(v: User[]) { return v[0].save(); }
function validWritten(v: User[]) { return v[0].written('x'); }
function validOptional(v: User[]) { return v[0].optional(); }
function validRest(v: User[]) { return v[0].rest(1, 2); }
function validSpread(v: User[], empty: []) { return v[0].save(...empty); }
function validNestedReader(v: User[], fn: () => number) { return v[0].nestedReader(fn); }
function validTupleReader(v: User[]) { return v[0].tupleReader([1,2]); }
function validReader(v: User[]) { return v[0].reader(7); }
function validTypedReader(v: User[]) { return v[0].typedReader(7); }
function validReaderSpread(v: User[], one: [number]) { return v[0].reader(...one); }
function validReadonlySpread(v: User[], one: readonly [number]) { return v[0].reader(...(one)); }
function validInlineSpread(v: User[]) { return v[0].reader(...([1, /* trailing */] as const)); }
function validAssertedSpread(v: User[]) { return v[0].reader(...<const>[1]); }
function validObjectSpread(v: User[], both: readonly [User, { id: number, name: string, active?: boolean }]) {
  return v[0].pair(...both);
}
function validMixedSpread(v: User[], rest: [right: { id: number, name: string }]) {
  return v[0].pair(v[0], ...rest);
}
`;
for (const [file, text] of [
  ['app.ts', source],
  ['App.vue', `<script lang="ts">\n${source}</script>`],
]) {
  describe(file, () => {
    const fixture = useFixture(
      'typed-indexed-invocations',
      { [file]: text },
      { workerPoolSize: 1, skipGraphPhases: true },
    );
    it('checks the called member after its receiver has selected an array element', () => {
      const calls = getRelationships(fixture(), 'CALLS');
      const linked = (caller: string, name: string) =>
        calls.some((edge) => edge.source === caller && edge.target === name);
      for (const [caller, name] of [
        ['wrongArity', 'save'],
        ['wrongFieldArity', 'handler'],
        ['wrongMixedSpread', 'save'],
        ['wrongNonemptySpread', 'save'],
        ['wrongObjectSpread', 'pair'],
        ['wrongObjectCount', 'save'],
        ['wrongReader', 'reader'],
        ['wrongNestedReader', 'nestedReader'],
        ['wrongTupleReader', 'tupleReader'],
        ['missingReaderArg', 'reader'],
        ['wrongEmptyReader', 'reader'],
        ['wrongSpareReader', 'reader'],
        ['wrongSparseReader', 'reader'],
        ['wrongGetter', 'value'],
        ['wrongNoncallable', 'marker'],
      ])
        expect.soft(linked(caller, name), caller).toBe(false);
      for (const [caller, name] of [
        ['validInvoke', 'handler'],
        ['validSave', 'save'],
        ['validWritten', 'written'],
        ['validOptional', 'optional'],
        ['validRest', 'rest'],
        ['validSpread', 'save'],
        ['validMerged', 'save'],
        ['validObjectSpread', 'pair'],
        ['validMixedSpread', 'pair'],
      ])
        expect.soft(linked(caller, name), caller).toBe(true);
      // The callable returned by the getter has its own declaration. A
      // same-name edge to the accessor would hide a wrong target here.
      const offset = file === 'App.vue' ? 1 : 0;
      for (const [caller, name, row, column] of [
        ['validReader', 'reader', 8, 24],
        ['validNestedReader', 'nestedReader', 9, 30],
        ['validTupleReader', 'tupleReader', 10, 29],
        ['validTypedReader', 'typedReader', 11, 52],
        ['validReaderSpread', 'reader', 8, 24],
        ['validReadonlySpread', 'reader', 8, 24],
        ['validInlineSpread', 'reader', 8, 24],
        ['validAssertedSpread', 'reader', 8, 24],
      ] as const) {
        const actual = calls
          .filter((edge) => edge.source === caller)
          .map((edge) => edge.rel.targetId);
        expect(actual).toEqual([
          'Function:' + file + ':User.' + name + '.fn@' + (row + offset) + ':' + column,
        ]);
      }
      for (const edge of calls)
        expect
          .soft(edge.source.startsWith('wrong') || edge.source === 'missingReaderArg', edge.source)
          .toBe(false);
    });
  });
}

const js = `class User { handler = () => 1; }
function extra(values = [new User()]) { return values[0].handler('allowed'); }`;
const script = useFixture(
  'javascript-indexed-invocation',
  { 'App.vue': `<script lang="js">\n${js}</script>` },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('leaves the JavaScript invocation open when its array element type is unknown', () => {
  const graph = script();
  // The unannotated receiver is unresolved on main. JavaScript permits the extra argument.
  const bound = getRelationships(graph, 'CALLS').some(
    (edge) => edge.source === 'extra' && edge.target === 'handler',
  );
  const open = graph.resolutionOutcomes?.some(
    (outcome) =>
      outcome.kind === 'suppressed' &&
      outcome.name === 'handler' &&
      outcome.reason === 'receiver-unresolved',
  );
  expect(bound || open).toBe(true);
});
