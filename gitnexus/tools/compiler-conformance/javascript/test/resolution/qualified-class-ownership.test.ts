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
