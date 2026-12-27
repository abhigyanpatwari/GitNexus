import { it } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

it('resolves a namespace constructor and its instance to the same export on replay', async () => {
  await assertCachedCalls(
    {
      'models.js': 'export class Original { run() {} }',
      'barrel.js': "export { Original as Item } from './models.js';",
      'app.js': `import * as Models from './barrel.js';
class Item { run() {} }
class Missing {}
export function stored() {
  const value = new Models /* path */ . Item();
  value.run();
}
export function direct(Item) { new Models.Item().run(); }
export function plain() { new Item().run(); }
export function masked(Models) { new Models.Item(); }
export function absent() { new Models.Missing(); }`,
    },
    [
      'Function:app.js:stored -> Class:models.js:Original',
      'Function:app.js:stored -> Method:models.js:Original.run#0',
      'Function:app.js:direct -> Class:models.js:Original',
      'Function:app.js:direct -> Method:models.js:Original.run#0',
      'Function:app.js:plain -> Class:app.js:Item',
      'Function:app.js:plain -> Method:app.js:Item.run#0',
    ],
  );
});

it('keeps constructor qualifiers separate from same-name local classes', async () => {
  await assertCachedCalls(
    {
      'lib.js': `export class Correct { read() { return 1; } }
export class Group { plain() { return new Correct(); } }`,
      'app.js': `import * as api from './lib.js';
class Decoy { read() { return 2; } }
class Group { plain() { return new Decoy(); } }
export function fallback() { return new (api ?? api).Group().plain().read(); }
export function copied() { return new ({ Group: api.Group }).Group().plain().read(); }
export function keyed() { return new api['Group']().plain().read(); }
export function grouped() { const c = new (api['Group'])(); return c.plain().read(); }
const box = { Group: api.Group };
export function saved() { const c = new box['Group'](); return c.plain().read(); }
export function wrapped() { return new (box.Group)().plain().read(); }
const changed = { Group: api.Group };
export function write(value) { changed['Group'] = value; return new changed.Group().plain().read(); }
export function dynamic(key) { return new api[key]().plain().read(); }
export function dotted() { return new api['api.Group']().plain().read(); }
export function local() { return new ({ Group }).Group().plain().read(); }
export function unknown(value) { return new ({ Group: value }).Group().plain().read(); }
export function stored(cond) { const c = new (cond ? api : { Group }).Group(); return c.plain().read(); }
export function split(cond) { return new (cond ? api : { Group }).Group().plain().read(); }`,
    },
    [
      'Method:lib.js:Group.plain#0 -> Class:lib.js:Correct',
      'Method:app.js:Group.plain#0 -> Class:app.js:Decoy',
      ...['fallback', 'copied', 'keyed', 'grouped', 'saved', 'wrapped'].flatMap((name) => [
        'Function:app.js:' + name + ' -> Class:lib.js:Group',
        'Function:app.js:' + name + ' -> Method:lib.js:Group.plain#0',
        'Function:app.js:' + name + ' -> Method:lib.js:Correct.read#0',
      ]),
      'Function:app.js:local -> Class:app.js:Group',
      'Function:app.js:local -> Method:app.js:Group.plain#0',
      'Function:app.js:local -> Method:app.js:Decoy.read#0',
    ],
  );
});
