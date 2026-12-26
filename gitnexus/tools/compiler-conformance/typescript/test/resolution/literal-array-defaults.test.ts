import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const ext of ['js', 'ts']) {
  test('array defaults require a proven absent or undefined slot in .' + ext, async () => {
    const app = 'app.' + ext;
    const models = 'models.' + ext;
    const absent = [
      'empty',
      'hole',
      'explicit',
      'voided',
      'nested',
      'beside',
      'before',
      'parent',
      'explicitParent',
      'inner',
      'deep',
      'rest',
    ];
    const uncertain = [
      'spread',
      'shadow',
      'supplied',
      'unknownParent',
      'nullable',
      'shadowParent',
      'spreadParent',
      'spreadDefault',
      'unknownDefault',
      'present',
    ];
    const other = ['concrete', 'fallback', 'provided'];
    const grouped = ext === 'ts' ? '([] as const)' : '[]';
    await assertCachedCalls(
      {
        [models]: 'export class Item { save() {} } export class Other { save() {} }',
        [app]: `import { Item, Other } from './models.js';
export function empty() { const [v = new Item()] = (${grouped}); v.save(); }
export function hole() { const [, v = new Item()] = [1, /* omitted */ , 3]; v.save(); }
export function explicit() { const [v = new Item()] = [(/* value */ undefined)]; v.save(); }
export function voided() { const [v = new Item()] = [void 0]; v.save(); }
export function nested() { const [[v = new Item()]] = [([])]; v.save(); }
export function beside() { const [, v = new Item()] = [new Other()]; v.save(); }
export function before(xs) { const [v = new Item()] = [undefined, ...xs]; v.save(); }
export function parent() { const [[v = new Item()] = (${grouped})] = []; v.save(); }
export function explicitParent() { const [[v = new Item()] = []] = [undefined]; v.save(); }
export function inner() { const [[[v = new Item()] = []]] = [[]]; v.save(); }
export function deep() { const [, [[v = new Item()] = []] = []] = [0, void 0]; v.save(); }
export function rest() { const [...[[v = new Item()] = []]] = []; v.save(); }
export function fallback() { const [[v = new Item()] = [new Other()]] = [undefined]; v.save(); }
export function provided() { const [[v = new Item()] = []] = [[new Other()]]; v.save(); }
export function shadowParent(undefined) { const [[v = new Item()] = []] = [undefined]; v.save(); }
export function spreadParent(xs) { const [[v = new Item()] = []] = [...xs]; v.save(); }
export function spreadDefault(xs) { const [[v = new Item()] = [...xs]] = []; v.save(); }
export function unknownDefault(x) { const [[v = new Item()] = x] = []; v.save(); }
export function present(x) { const [[v = new Item()] = []] = [x]; v.save(); }
export function concrete() { const [v = new Item()] = [new Other()]; v.save(); }
export function spread(xs) { const [v = new Item()] = [...xs, undefined]; v.save(); }
export function shadow(undefined) { const [v = new Item()] = [undefined]; v.save(); }
export function supplied(x) { const [v = new Item()] = [x]; v.save(); }
export function unknownParent(x) { const [[v = new Item()]] = [x]; v.save(); }
export function nullable() { const [v = new Item()] = [null]; v?.save(); }`,
      },
      [
        ...[...absent, ...uncertain, ...other].map(
          (f) => `Function:${app}:${f} -> Class:${models}:Item`,
        ),
        ...['beside', ...other].map((f) => `Function:${app}:${f} -> Class:${models}:Other`),
        ...absent.map((f) => `Function:${app}:${f} -> Method:${models}:Item.save#0`),
        ...other.map((f) => `Function:${app}:${f} -> Method:${models}:Other.save#0`),
      ],
    );
  });
}
