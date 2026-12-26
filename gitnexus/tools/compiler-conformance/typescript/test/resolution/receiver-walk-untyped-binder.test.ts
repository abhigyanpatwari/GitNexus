import { memberCalls, declinesAt } from '../../../../../test/helpers/resolution-graph.js';
import { describe, expect, it, useFixture } from '../../../support/fixtures.js';
describe('TypeScript — untyped parameters and arrow parameters (already stopped by name claims)', () => {
  const run = useFixture('dart11-ts', {
    'models.ts': `export class Address {
  saveTs() {}
}

export class Other {
  saveTs() {}
}
`,
    'app.ts': `import { Address } from './models';

export const cs: Address = new Address();

export function gTs(cs) {
  cs.saveTs();
}

export function fTs(cs: Address) {
  const inner = (cs) => {
    cs.saveTs();
  };
  cs.saveTs();
}

export function fPlain(cs: Address, items) {
  {
    const cs = items[0];
    cs.saveTs();
  }
}
`,
  });

  it('only the typed outer parameter site resolves', () => {
    expect(memberCalls(run(), 'saveTs')).toEqual([
      'Function:app.ts:fTs -> Method:models.ts:Address.saveTs#0 @13:2',
    ]);
  });

  it('records no lexical-binder decline: TypeScript stops through name claims, not lexical names', () => {
    expect(declinesAt(run(), 'app.ts', 6, 2, 'saveTs')).toEqual([]);
    expect(declinesAt(run(), 'app.ts', 11, 4, 'saveTs')).toEqual([]);
    expect(declinesAt(run(), 'app.ts', 19, 4, 'saveTs')).toEqual([]);
  });
});
