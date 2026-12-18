import { describe, expect, getRelationships, it, useFixture } from '../../../support/fixtures.js';

describe('C++ parameter shadowing across scopes (#4483)', () => {
  const result = useFixture('cpp-parameter-scopes', {
    'app.cpp': `class Address { public: void before() {} void after() {} void save() {} };
class User { public: void before() {} void after() {} void save() {} };
void control(Address l) { l.save(); }
void partial(Address l, bool flag) { l.before(); if (flag) { User l; l.save(); } l.after(); }
`,
  });

  it.each([
    { caller: 'control#1~Address', targets: ['Method:app.cpp:Address.save#0'] },
    {
      caller: 'partial#2~Address,bool',
      targets: [
        'Method:app.cpp:Address.after#0',
        'Method:app.cpp:Address.before#0',
        'Method:app.cpp:User.save#0',
      ],
    },
  ])('resolves every call in $caller', ({ caller, targets }) => {
    const calls = getRelationships(result(), 'CALLS')
      .filter(({ rel }) => rel.sourceId === `Function:app.cpp:${caller}`)
      .map(({ rel }) => rel.targetId);
    expect([...new Set(calls)].sort()).toEqual(targets);
  });
});
