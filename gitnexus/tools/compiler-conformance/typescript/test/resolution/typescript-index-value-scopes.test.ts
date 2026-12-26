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
`;
const result = useFixture(
  'ts-index-value-scopes',
  { 'app.ts': source, 'tsconfig.json': '{"compilerOptions":{"strict":true,"target":"ES2022"}}' },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('resolves constant keys through ordinary lexical scopes and checks enum records', () => {
  const graph = result();
  const calls = getRelationships(graph, 'CALLS').filter((e) => e.target === 'save');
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
  for (const name of ['goodParameter', 'goodNumeric', 'goodEnumKey', 'goodEnumMember'])
    expect(
      calls.some(
        (edge) => edge.rel.targetId === 'Method:app.ts:User.save#0' && edge.source === name,
      ),
      name,
    ).toBe(true);
});

it('does not reuse the initializer after a local key changes', () => {
  const calls = getRelationships(result(), 'CALLS').filter((edge) => edge.target === 'save');
  expect(
    calls.filter((edge) => edge.source === 'stableIndex').map((edge) => edge.rel.targetId),
  ).toEqual(['Method:app.ts:AtZero.save#0']);
  // A later analysis can resolve the new value. Neither the stale property nor
  // the broader string signature is a valid target after these writes.
  for (const name of ['assignAfter', 'writeLater', 'assignPattern']) {
    expect(
      calls.filter(
        (edge) => edge.source === name && edge.rel.targetId !== 'Method:app.ts:Other.save#0',
      ),
      name,
    ).toEqual([]);
  }
});
