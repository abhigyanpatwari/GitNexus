import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const ext of ['js', 'ts']) {
  it('requires the full receiver to select a static method in .' + ext, async () => {
    const app = 'app.' + ext;
    const models = 'models.' + ext;
    const call = (name: string) => 'Function:' + app + ':' + name + ' -> ';
    const check = 'Method:' + models + ':Unit.check#0';
    await assertCachedCalls(
      {
        [models]: 'export class Unit { static check() {} } export { Unit as Shared };',
        ['outside.' + ext]: `export class Branch { static ping() {} }
export class Shared { static check() {} }`,
        [app]: `import * as Models from './models.js';
class Local { static look() {} }
export function missing() { Remote.Branch.ping(); }
export function nested() { Remote.group.Branch.ping(); }
export function grouped() { (Remote.Branch).ping(); }
export function optional() { Remote?.Branch?.ping(); }
export function returned() { unknown().Branch.ping(); }
export function sameFile() { Remote.Local.look(); }
export function shadowed(Models) { Models?.Unit.check(); }
export function absent() { Models?.Branch.ping(); }
export function early() { Mod?.Unit.check(); const Mod = require('./models.js'); }
export function viaNamespace() { Models.Unit.check(); }
export function viaOptional() { Models?.Unit.check(); }
export function viaExport() { (Models /* path */ ?. Shared).check(); }
export function viaAlias() { const Alias = Models.Unit; Alias.check(); }
export function viaRequire() { const Mod = require('./models.js'); Mod.Unit.check(); }
export function local() { Local.look(); }`,
      },
      [
        call('viaNamespace') + check,
        call('viaOptional') + check,
        call('viaExport') + check,
        call('viaAlias') + check,
        call('viaRequire') + check,
        call('local') + 'Method:' + app + ':Local.look#0',
      ],
    );
  });
}

it('keeps JSDoc result owners for namespace class values through cache replay', async () => {
  await assertCachedCalls(
    {
      'factory.js': `export class Result { read() { return 1; } }
export class Instance { read() { return 2; } }
export class Owner {
  /** @returns {Result} */
  static make() { throw 1; }
  /** @returns {Instance} */
  make() { throw 1; }
  /** @returns {Instance} */
  instanceOnly() { throw 1; }
}
export class Sub extends Owner {}`,
      'bridge.js': "export * as ns from './factory.js';",
      'app.js': `import * as api from './factory.js';
import * as bridge from './bridge.js';
const copy = api;
export function direct() { return api.Owner.make().read(); }
export function saved() { const x = bridge.ns.Sub.make(); return x.read(); }
export function copied() { return copy.Owner.make().read(); }
export function wrong() { return api.Owner.instanceOnly().read(); }
export function shadow(api) { return api.Owner.make().read(); }`,
    },
    ['direct', 'saved', 'copied'].flatMap((name) => [
      `Function:app.js:${name} -> Method:factory.js:Owner.make#0@5:2`,
      `Function:app.js:${name} -> Method:factory.js:Result.read#0`,
    ]),
  );
});
