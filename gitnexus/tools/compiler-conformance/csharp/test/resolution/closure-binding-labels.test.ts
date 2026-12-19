import { callTargetsFor } from '../../../support/worker.js';
import { describe, expect, it } from '../../../support/fixtures.js';
describe('closure bindings resolve in the remaining languages (#2693)', () => {
  it('C#: handler(1) resolves', async () => {
    const targets = await callTargetsFor(
      'A.cs',
      'using System;\nclass A {\n' +
        '  static Func<int,int> handler = x => x;\n' +
        '  int Caller() { return handler(1); }\n}\n',
    );

    expect(targets).toEqual(['Function:A.cs:A.handler']);
  });
});
