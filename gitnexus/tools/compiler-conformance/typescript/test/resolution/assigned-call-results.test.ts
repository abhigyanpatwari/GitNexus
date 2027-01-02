import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it, writeFixtureRepo } from '../../../support/fixtures.js';
import { compareProject } from '../../check.mjs';

it.each(['js', 'ts'])(
  'keeps assigned call results on their exact declarations in .%s',
  async (ext) => {
    const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-assigned-call-'));
    try {
      const js = ext === 'js';
      writeFixtureRepo(root, {
        'tsconfig.json': JSON.stringify({
          compilerOptions: {
            allowJs: true,
            checkJs: true,
            module: 'ESNext',
            noEmit: true,
            types: [],
          },
        }),
        ['models.' + ext]: `export class User { save() {} }
${js ? '/** @returns {User} */' : ''}
export function getUser()${js ? '' : ': User'} { return new User(); }
`,
        ['entry.' + ext]: `import { getUser } from './models.js';
class User { save() {} }
export function run() {
  let u;
  u = getUser();
  {
    const u = new User();
    u.save();
  }
  u.save();
}
export function nested() {
  const u = new User();
  {
    let u;
    u = getUser();
    u.save();
  }
  u.save();
}
`,
      });
      const { counts } = await compareProject(root);
      assert.equal(counts.IMPORTS, 1);
      assert.equal(counts.CALLS, 9);
      assert.equal(counts.USES, 1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

it('attributes named JSDoc types to the documented declaration at their exact ranges', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-doc-references-'));
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          allowJs: true,
          checkJs: true,
          module: 'ESNext',
          noEmit: true,
          types: [],
        },
      }),
      'models.js': 'export class User {}\n',
      'decoy.js': 'export class User {} export class Missing {}\n',
      'entry.js': `import { User } from './models.js';
export class Source {
  /** @returns {User} */
  make() { return new User(); }
}
/**
 * @return { User }
 */
export const arrow = () => new User();
/** @type {User} */
export const owner = new User();
/** @param {User} value */
export function store(value) { return value; }
/** @returns {Missing} */
export function unresolved() { return null; }
`,
    });
    const { counts } = await compareProject(root, {}, ['entry.js:14:14 TS2304']);
    assert.equal(counts.USES, 4);
    assert.equal(counts.CALLS, 3);
    assert.equal(counts.IMPORTS, 1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('reads the declared variable after a typed closure write without losing receiver evidence', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'gitnexus-closure-write-'));
  try {
    writeFixtureRepo(root, {
      'tsconfig.json': JSON.stringify({
        compilerOptions: {
          module: 'NodeNext',
          strict: true,
          noEmit: true,
          types: ['node'],
          typeRoots: [path.resolve(import.meta.dirname, '../../../../../node_modules/@types')],
        },
      }),
      'entry.cts': `let cache: number | null = null;
exports.cache = function(value: number) {
  cache = value;
  return cache;
};
`,
      'scopes.ts': `class Item { run() {} }
class Decoy { run() {} }
let current: Item | Decoy | null = null;
export function save(value: Item) {
  current = value;
  current.run();
  return current;
}
export function outer() {
  let current = 0;
  function replace(value: number) {
    const copy = value;
    current = copy;
    return current;
  }
  return replace;
}
export function shadow(current: number, value: number) {
  current = value;
  return current;
}
`,
    });
    const { pipeline, counts } = await compareProject(root, { workerPoolSize: 1 });
    assert.equal(counts.VARIABLE_READS, 3);
    assert.equal(counts.CALLS, 1);
    assert.deepEqual(
      [...pipeline.graph.iterRelationshipsByType('ACCESSES')].map((edge) => edge.id).sort(),
      [
        'rel:ACCESSES:File:entry.cts->Function:entry.cts:cache:write:2:0:5:1',
        'rel:ACCESSES:Function:entry.cts:cache->Const:entry.cts:cache:read:4:9:4:14',
        'rel:ACCESSES:Function:scopes.ts:outer->Function:scopes.ts:outer.replace@10:2:read:16:9:16:16',
        'rel:ACCESSES:Function:scopes.ts:save->Const:scopes.ts:current:read:7:9:7:16',
      ],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
