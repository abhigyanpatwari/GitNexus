import { expect, it } from 'vitest';
import { getRelationships, useFixture } from './helpers.js';
const source = `export class User { save(){return 1} }
export class Other { save(){return 2} }
interface Table<T>{[n:number]:T}
interface Derived<T> extends Table<T>{}
type Slots<K extends PropertyKey,V> = {[P in K]: V};
enum Flag {A}
const F=0.5, Zero=0;
export function wrongMapped<K extends PropertyKey>(xs:Slots<K,User>){return xs[0].save();}
export function rightMapped<K extends PropertyKey>(xs:Slots<K,User>,k:K){return xs[k].save();}
export function wrongInherited(xs:Derived<User>){return xs['text'].save();}
export function rightInherited(xs:Derived<User>){return xs[0].save();}
export function wrongClosure<K extends PropertyKey>(xs:User[],k:K){return (()=>xs[k].save())();}
export function wrongBlock<K extends PropertyKey>(xs:User[],k:K){const shadow=xs;{const xs=shadow;return xs[k].save();}}
export function rightClosure<K extends PropertyKey>(xs:User[],k:K){return ((k:number)=>xs[k].save())(0);}
export function wrongFraction(xs:Record<Flag,User>){return xs[-F].save();}
export function wrongFormatted(xs:Record<Flag,User>){return xs[\`field\${1}\`].save();}
export function rightZero(xs:Record<Flag,User>){return xs[Zero].save();}
export function rightNarrow(xs:User[],k:unknown){if(typeof k==='number') return (()=>xs[k].save())();}
`;
const fixture = useFixture(
  'ts-declared-index-domains',
  { 'app.ts': source, 'tsconfig.json': '{"compilerOptions":{"strict":true}}' },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('follows a declared key domain through a mapped type, base and unshadowed closure', () => {
  const g = fixture();
  const saves = getRelationships(g, 'CALLS').filter((e) => e.target === 'save');
  for (const name of [
    'wrongMapped',
    'wrongInherited',
    'wrongClosure',
    'wrongBlock',
    'wrongFraction',
    'wrongFormatted',
  ]) {
    expect(
      saves.some((e) => e.source === name),
      name,
    ).toBe(false);
    const line = source.split('\n').findIndex((s) => s.includes('function ' + name)) + 1;
    expect(
      g.resolutionOutcomes?.some(
        (o) => o.kind === 'suppressed' && o.name === 'save' && o.range.startLine === line,
      ),
      name,
    ).toBe(true);
  }
  for (const name of ['rightMapped', 'rightInherited', 'rightClosure', 'rightZero', 'rightNarrow'])
    expect(
      saves.some((e) => e.source === name),
      name,
    ).toBe(true);
});
