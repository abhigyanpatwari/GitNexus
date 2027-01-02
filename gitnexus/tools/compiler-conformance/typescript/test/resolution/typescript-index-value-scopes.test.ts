import { expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';
const source = `export class User { save() { return 1; } }
export class Other { save() { return 2; } }
const flag = true, amount = 0.5;
enum Flag { A, B=3 }
function key() { return true; }
export function wrongClosure(xs: User[]) { return (() => xs[flag].save())(); }
export function wrongBlock(xs: User[]) { const first=xs; { const copy=first; return copy[key()].save(); } }
export function goodShadow(xs: User[]) { { const flag=0; return xs[flag].save(); } }
export function goodParameter(xs: User[]) { return ((flag: number) => xs[flag].save())(0); }
export function wrongNegativeMap(xs: Map<string,User>) { return xs[-amount].save(); }
export function goodNumeric(xs: User[]) { return xs[-amount].save(); }
export function wrongEnumKey(xs: Record<Flag,User>) { return xs[2].save(); }
export function wrongEnumText(xs: Record<Flag,User>) { return xs["str"].save(); }
export function goodEnumKey(xs: Record<Flag,User>) { return xs[3].save(); }
export function goodEnumMember(xs: Record<Flag,User>) { return xs[Flag.A].save(); }
export function wrongMapEnum(xs: Map<string,User>) { return xs[Flag.A].save(); }
export class AtZero { save() { return 3; } }
interface IndexSlots { [name: string]: User; [slot: number]: Other; 0: AtZero }
export function stableIndex(xs:IndexSlots) { let k:'0'|'1'='0', j=1; return xs[k].save(); }
export function assignAfter(xs:IndexSlots) { let k:'0'|'1'='0'; k='1'; return xs[k].save(); }
export function writeLater(xs:IndexSlots) { let k:'0'|'1'='0', j=(k='1'); return xs[k].save(); }
export function assignPattern(xs:IndexSlots) { let k:'0'|'1'='0'; ({k}={k:'1'}); return xs[k].save(); }
export function capturedWrite(xs: IndexSlots) {
  let k: 0 | 1 = 0;
  const change = () => { k = 0 };
  k = 1;
  change();
  return xs[k].save();
}
export function conditionalWrite(xs: IndexSlots, test: boolean) {
  let k: 0 | 1 = 0;
  k = 1;
  if (test) k = 0;
  return xs[k].save();
}
export function repeatedTarget(xs: IndexSlots) {
  let k: 0 | 1 = 0;
  [k, k] = [1, 0];
  return xs[k].save();
}
export function repeatedUnknown(xs: IndexSlots, value: 0 | 1) {
  let k: 0 | 1 = 0;
  [k, k] = [1, value];
  return xs[k].save();
}
export function escapedPattern(xs: IndexSlots) {
  let k: 0 | 1 = 0, change: () => void;
  [k, change] = [1, () => { k = 0; }];
  change();
  return xs[k].save();
}
export function defaultPattern(xs: IndexSlots) {
  let k: 0 | 1 = 0, other = 0;
  [k, other = (k = 0)] = [1];
  return xs[k].save();
}
export function dynamicSpread(xs: IndexSlots, values: { k?: 0 | 1 }) {
  let k: 0 | 1 = 0;
  ({ k } = { k: 1, ...values });
  return xs[k].save();
}
export function getterPattern(xs: IndexSlots) {
  let k: 0 | 1 = 0, other = 0;
  ({ k, other } = { k: 1, get other() { k = 0; return 1; } });
  return xs[k].save();
}
export function hoistedWrite(xs: IndexSlots) {
  let k: 0 | 1 = 0;
  k = 1;
  change.call(null);
  return xs[k].save();
  function change() { k = 0; }
}
export function capturedBefore(xs: IndexSlots) {
  const change = () => { k = 0 };
  let k: 0 | 1 = 0;
  k = 1;
  (change)();
  return xs[k].save();
}
export function indirectWrite(xs: IndexSlots) {
  const box = { mutate() { k = 0 } };
  let k: 0 | 1 = 0;
  k = 1;
  box.mutate();
  return xs[k].save();
}
export function arrayWrite(xs: IndexSlots) {
  const box = { mutate() { k = 0 } };
  let k: 0 | 1 = 0;
  k = 1;
  return [box.mutate(), xs[k].save()];
}
export function constructorWrite(xs: IndexSlots) {
  const Change = class { constructor() { k = 0; } };
  let k: 0 | 1 = 0;
  k = 1;
  new Change();
  return xs[k].save();
}
export function evalParameter(xs: IndexSlots, k: 0) {
  eval('k = 1');
  return xs[k].save();
}
export function coercedIndex(xs: IndexSlots, k: unknown) {
  if (k == 0) return xs[k].save();
}
export function changedBeforeCopy(xs: IndexSlots, k: number) {
  if (k === 0) {
    eval('k = 1');
    const saved = k;
    return xs[saved].save();
  }
}
export function assertedEval(xs: IndexSlots, k: 0) {
  eval!('k = 1');
  return xs[k].save();
}
export function hoistedEval(xs: IndexSlots, k: 0) {
  change();
  return xs[k].save();
  function change() { eval('k = 1'); }
}
export function defaultEval(xs: IndexSlots, k: 0, value = eval('k = 1')) {
  return xs[k].save();
}
export function defaultWriter(xs: IndexSlots, k: 0, change = () => { eval('k = 1'); }) {
  change();
  return xs[k].save();
}
export function simpleDefault(xs: IndexSlots, k: 0, value = k) {
  key();
  return xs[k].save();
}
export function shadowedWriter(xs: IndexSlots) {
  function set() { k = 0; }
  let k: 0 | 1 = 1;
  { let k = 0; set(); }
  return xs[k].save();
}
export function readGetter(xs: IndexSlots) {
  const box = { get mutate() { k = 0; return 1; } };
  let k: 0 | 1 = 0;
  k = 1;
  box.mutate;
  return xs[k].save();
}
export function callSetter(xs: IndexSlots) {
  const box = { set mutate(value: 0) { k = value; } };
  let k: 0 | 1 = 0;
  k = 1;
  box.mutate = 0;
  return xs[k].save();
}
export function varWriter(xs: IndexSlots) {
  const box = { set mutate(value: 0) { k = value; } };
  var k: 0 | 1 = 1;
  box.mutate = 0;
  return xs[k].save();
}
export function afterCall(xs: IndexSlots, k: 0) { key(); return xs[k].save(); }
export function afterArrayCall(xs: IndexSlots, k: 0) { return [key(), xs[k].save()]; }
export function destructuredDefault(xs: IndexSlots, k: 0, { n = eval('k = 1') }: { n?: number }) {
  return xs[k].save();
}
export function destructuredRead(xs: IndexSlots) {
  const box = { get value() { k = 0; return 1; } };
  let k: 0 | 1 = 1;
  const { value } = box;
  return xs[k].save();
}
export function spreadRead(xs: IndexSlots) {
  const values = { *[Symbol.iterator]() { k = 0; yield 1; } };
  let k: 0 | 1 = 1;
  return [...values, xs[k].save()];
}
export function coercedRead(xs: IndexSlots) {
  const box = { valueOf() { k = 0; return 1; } };
  let k: 0 | 1 = 1;
  +box;
  return xs[k].save();
}
interface SlotHolder { items: IndexSlots }
export function receiverRead(xs: IndexSlots) {
  const box: SlotHolder = { get items() { k = 0; return xs; } };
  let k: 0 | 1 = 1;
  return box.items[k].save();
}
export function savedBeforeRead(xs: IndexSlots) {
  const box = { get value() { k = 0; return 1; } };
  let k: 0 | 1 = 1;
  const saved = k;
  const { value } = box;
  return xs[saved].save();
}
export function mixedCoercion(xs: IndexSlots, k: 0 | '00' | 'other') {
  if (k == 0) return xs[k].save();
}
export function manyRemaining(xs: IndexSlots, k: 0 | 1 | 2) {
  if (k !== 2) return xs[k].save();
}
export function capturedParameterWrite(xs: IndexSlots, k: 0 | 1) {
  function reset() { k = 0; }
  k = 1;
  reset();
  return xs[k].save();
}
export function contradictoryGuard(xs: IndexSlots) {
  const k = 0;
  if (k === 1) return xs[k].save();
}
export function conditionalElement(xs: IndexSlots, k: 0 | 1, test: boolean) {
  return [test && (k = 0), xs[k].save()];
}
export function invokedElement(xs: IndexSlots, k: 0 | 1) {
  function reset() { k = 0; }
  return [k = 1, reset(), xs[k].save()];
}
`;
const result = useFixture(
  'ts-index-value-scopes',
  { 'app.ts': source, 'tsconfig.json': '{"compilerOptions":{"strict":true,"target":"ES2022"}}' },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('resolves constant keys through ordinary lexical scopes and checks enum records', () => {
  const graph = result();
  const all = getRelationships(graph, 'CALLS');
  const calls = all.filter((e) => e.target === 'save');
  const invalid = [
    'wrongClosure',
    'wrongBlock',
    'wrongNegativeMap',
    'wrongEnumKey',
    'wrongEnumText',
    'wrongMapEnum',
  ];
  for (const name of invalid) {
    expect(
      calls.some((edge) => edge.source === name),
      name,
    ).toBe(false);
    const position =
      source.split('\n').findIndex((line) => line.startsWith('export function ' + name + '(')) + 1;
    expect(
      graph.resolutionOutcomes?.some(
        (o) => o.kind === 'suppressed' && o.name === 'save' && o.range.startLine === position,
      ),
      name,
    ).toBe(true);
  }
  // The immediately invoked arrow owns the member call and shadows the outer boolean.
  const outer = 'Function:app.ts:goodParameter';
  const inner = outer + '.fn@8:52';
  expect(
    all
      .filter(({ rel }) => rel.sourceId === outer || rel.sourceId === inner)
      .map(({ rel }) => rel.id)
      .sort(),
  ).toEqual(
    [
      `rel:CALLS:${inner}->Method:app.ts:User.save#0:9:70:9:85`,
      `rel:CALLS:${outer}->${inner}:9:51:9:89`,
    ].sort(),
  );
  expect(calls.some(({ rel }) => rel.sourceId === 'Function:app.ts:wrongClosure.fn@5:51')).toBe(
    false,
  );
  for (const name of ['goodNumeric', 'goodEnumKey', 'goodEnumMember'])
    expect(
      calls.some(
        (edge) => edge.rel.targetId === 'Method:app.ts:User.save#0' && edge.source === name,
      ),
      name,
    ).toBe(true);
});

it('does not reuse the initializer after a local key changes', () => {
  const calls = getRelationships(result(), 'CALLS').filter((edge) => edge.target === 'save');
  for (const name of [
    'stableIndex',
    'afterCall',
    'afterArrayCall',
    'simpleDefault',
    'repeatedTarget',
  ]) {
    expect(
      calls.filter((edge) => edge.source === name).map((edge) => edge.rel.targetId),
      name,
    ).toEqual(['Method:app.ts:AtZero.save#0']);
  }
  for (const name of ['assignAfter', 'writeLater', 'assignPattern', 'savedBeforeRead']) {
    expect(
      calls.filter((edge) => edge.source === name).map((edge) => edge.rel.targetId),
      name,
    ).toEqual(['Method:app.ts:Other.save#0']);
  }
  for (const name of [
    'capturedWrite',
    'conditionalWrite',
    'repeatedUnknown',
    'escapedPattern',
    'defaultPattern',
    'dynamicSpread',
    'getterPattern',
    'hoistedWrite',
    'capturedBefore',
    'indirectWrite',
    'arrayWrite',
    'constructorWrite',
    'evalParameter',
    'coercedIndex',
    'changedBeforeCopy',
    'assertedEval',
    'hoistedEval',
    'defaultEval',
    'defaultWriter',
    'shadowedWriter',
    'readGetter',
    'callSetter',
    'varWriter',
    'destructuredDefault',
    'destructuredRead',
    'spreadRead',
    'coercedRead',
    'receiverRead',
    'mixedCoercion',
    'manyRemaining',
    'capturedParameterWrite',
    'contradictoryGuard',
    'conditionalElement',
    'invokedElement',
  ]) {
    expect(
      calls.filter((edge) => edge.source === name),
      name,
    ).toEqual([]);
  }
});
