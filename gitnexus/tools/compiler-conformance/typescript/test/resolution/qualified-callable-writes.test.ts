import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';

for (const file of ['app.js', 'app.ts']) {
  test('orders local receiver and method writes independently in ' + file, async () => {
    const library = `export class User { save() {return 1} }
export function replacement() {return 2}
export function next() {return 3}`;
    const caller = 'Function:' + file + ':';
    const method = ' -> Method:user.js:User.save#0';
    await assertCachedCalls(
      {
        'user.js': library,
        'decoy.js': library,
        [file]: `import {User, replacement, next} from './user.js';
export function ordered() {
  const x = new User();
  const first = x.save;
  x.save = replacement;
  const kept = x.save;
  x.save = next;
  return first()+kept()+x.save();
}
export function reset() {
  let x = new User();
  x.save = replacement;
  x = new User();
  return x.save();
}
export function shadow() {
  const x = new User();
  { const x = new User(); x.save = next; }
  return x.save();
}
export function early() {
  const x = new User();
  const prior = x.save;
  const result = prior();
  x.save = replacement;
  return result;
}`,
      },
      [
        ...['ordered', 'reset', 'shadow', 'early'].map(
          (name) => caller + name + ' -> Class:user.js:User',
        ),
        caller + 'ordered' + method,
        caller + 'ordered' + method,
        caller + 'ordered' + method,
        caller + 'ordered -> Function:user.js:replacement',
        caller + 'ordered -> Function:user.js:next',
        caller + 'reset' + method,
        caller + 'shadow' + method,
        caller + 'early' + method,
      ],
      ({ graph }) => {
        const sites = Array.from(graph.iterRelationshipsByType('CALLS'))
          .filter((edge) => edge.targetId.startsWith('Function:'))
          .map((edge) => [
            edge.targetId,
            edge.id.slice(edge.id.lastIndexOf(edge.targetId) + edge.targetId.length),
          ])
          .sort();
        assert.deepEqual(sites, [
          ['Function:user.js:next', ':8:24:8:32'],
          ['Function:user.js:replacement', ':8:17:8:23'],
        ]);
      },
    );
  });
}
