import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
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
