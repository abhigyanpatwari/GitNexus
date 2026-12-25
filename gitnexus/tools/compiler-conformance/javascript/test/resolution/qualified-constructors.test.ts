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
