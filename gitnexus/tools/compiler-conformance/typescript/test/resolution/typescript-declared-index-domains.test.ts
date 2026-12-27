import { expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';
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
export function wrongSignedZero(xs:Record<Flag,User>){return xs[+Zero].save();}
export function wrongNumber(xs:Record<Flag,User>,k:number){return xs[k].save();}
export function rightNegativeZero(xs:Record<Flag,User>){return xs[-0].save();}
export function rightNumeric(xs:Record<number,User>){return xs[-F].save();}
`;
const fixture = useFixture(
  'ts-declared-index-domains',
  { 'app.ts': source, 'tsconfig.json': '{"compilerOptions":{"strict":true}}' },
  { workerPoolSize: 1, skipGraphPhases: true },
);
it('follows a declared key domain through a mapped type, base and unshadowed closure', () => {
  const g = fixture();
  const calls = getRelationships(g, 'CALLS');
  const saves = calls.filter((e) => e.target === 'save');
  for (const name of [
    'wrongMapped',
    'wrongInherited',
    'wrongClosure',
    'wrongBlock',
    'wrongFraction',
    'wrongFormatted',
    'wrongSignedZero',
    'wrongNumber',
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
  // The closure owns the member call. All three enclosing functions
  // invoke an arrow, including the one whose index must stay unresolved.
  expect(calls.map(({ rel }) => rel.id).sort()).toEqual(
    [
      'rel:CALLS:Function:app.ts:rightMapped->Method:app.ts:User.save#0:9:80:9:92',
      'rel:CALLS:Function:app.ts:rightInherited->Method:app.ts:User.save#0:11:56:11:68',
      'rel:CALLS:Function:app.ts:wrongClosure->Function:app.ts:wrongClosure.fn@11:75:12:74:12:94',
      'rel:CALLS:Function:app.ts:rightClosure->Function:app.ts:rightClosure.fn@13:75:14:74:14:103',
      'rel:CALLS:Function:app.ts:rightClosure.fn@13:75->Method:app.ts:User.save#0:14:87:14:99',
      'rel:CALLS:Function:app.ts:rightZero->Method:app.ts:User.save#0:17:55:17:70',
      'rel:CALLS:Function:app.ts:rightNarrow->Function:app.ts:rightNarrow.fn@17:81:18:80:18:100',
      'rel:CALLS:Function:app.ts:rightNarrow.fn@17:81->Method:app.ts:User.save#0:18:85:18:97',
      'rel:CALLS:Function:app.ts:rightNegativeZero->Method:app.ts:User.save#0:21:63:21:76',
      'rel:CALLS:Function:app.ts:rightNumeric->Method:app.ts:User.save#0:22:60:22:73',
    ].sort(),
  );
});
