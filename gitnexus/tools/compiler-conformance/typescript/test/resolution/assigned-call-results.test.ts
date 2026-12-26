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
