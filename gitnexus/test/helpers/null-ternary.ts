import assert from 'node:assert/strict';
import { getRelationships } from './resolution-graph.js';
import type { ResolutionTests } from './resolution-matrix.js';

export function registerNullTernaryCases(
  { describe, register, useFixture }: Pick<ResolutionTests, 'describe' | 'register' | 'useFixture'>,
  lang: 'TypeScript' | 'JavaScript',
  files: Record<string, string>,
) {
  describe(lang + ' null ternary initializers', () => {
    const result = useFixture('null-ternary-' + lang.toLowerCase(), files);
    const pingOwners = (caller: string) =>
      getRelationships(result(), 'CALLS')
        .filter((edge) => edge.source === caller && edge.target === 'ping')
        .map((edge) => edge.rel.targetId)
        .sort();
    const bindings = ['ctorOrNull', 'nullOrCtor', 'identOrNull'];
    const unbound = ['ctorOrUndefined'];
    // Only TypeScript follows the return type of makeSvc() and x.next().
    const callArms = lang === 'JavaScript' ? unbound : bindings;
    callArms.push('callOrNull', 'nullOrMemberCall');
    for (const caller of bindings) {
      register({
        title: caller + ' binds the value arm and calls Svc.ping only',
        run() {
          const owners = pingOwners(caller);
          assert.equal(owners.length, 1);
          assert.ok(owners[0].includes('Svc.ping'));
        },
      });
    }
    for (const caller of unbound) {
      register({
        title: caller + ' never links the other receiver',
        run() {
          assert.ok(!pingOwners(caller).some((id) => id.includes('Other.ping')));
        },
      });
    }
    for (const caller of ['shadowedUndefined', 'twoValueArms']) {
      register({
        title: caller + ' does not link a single receiver',
        run() {
          assert.notEqual(pingOwners(caller).length, 1);
        },
      });
    }
  });
}
