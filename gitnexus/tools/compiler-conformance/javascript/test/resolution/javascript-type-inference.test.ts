import assert from 'node:assert/strict';
import path from 'node:path';
import {
  describe,
  it,
  beforeAll,
  expect,
  FIXTURES,
  getRelationships,
  getNodesByLabel,
  runPipelineFromRepo,
  type PipelineResult,
} from '../../../support/fixtures.js';
import { compareCodeUnits } from '../../../compare.mjs';
import { javascriptReport } from '../../compiler-report.mjs';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { locatedCalls } from '../../../native/graph.mjs';
import { comparePublishedCalls } from '../../../typescript/check.mjs';

it('preserves local JSDoc alias and property identities across scopes and array reads', async () => {
  const files = {
    'people.js': `export class User { save() { return true; } }`,
    'roles.ts': `export class Admin { grant() { return true; } }`,
    'decoy.js': `export class User { save() { return false; } }
export class Admin { grant() { return false; } }
export class Item { save() { return false; } }`,
    'app.js': `import { User } from './people.js';
import { Admin } from './roles.js';
/** @typedef {User} Item */
/** @typedef {Item} Saved */
/** @typedef {Item[]} Items */
/**
 * @typedef {Object} Context
 * @property {Admin} admin
 * @prop {Item} entry
 * @property {Item[]} items
 */
/** @param {Item} item */
export function alias(item) { return item.save(); }
/** @param {Context} ctx */
export function member(ctx) { return ctx.admin.grant(); }
/** @param {Context} ctx */
export function copied(ctx) { return ctx.entry.save(); }
/** @param {Context} ctx */
export function entries(ctx) { return ctx.items[0].save(); }
/** @param {Context[]} list */
export function selected(list) { return list[0].admin.grant(); }
/** @param {Item[]} items */
export function indexed(items) { return items[0].save(); }
/** @param {Items} items */
export function many(items) { return items[0].save(); }
/** @param {ReadonlyArray<Item>} items */
export function readonly(items) { return items[0].save(); }
/** @param {Saved} item */
export function shadow(item) {
  class User { save() { return false; } }
  return item.save();
}
/** @param {Context} ctx */
export function local(ctx) {
  class Admin { grant() { return false; } }
  return ctx.admin.grant();
}
/** @type {Item} */
const current = new User();
/** @returns {Saved} */
function get() { return current; }
export function typed() { return current.save(); }
export function wrapped() { return get().save(); }
export function scope() {
  const Item = 0;
  /** @param {Item[]} items */
  function inner(items) { return items[0].save(); }
}
/** @param {Item} item */
export function body(item) {
  class Item { save() { return false; } }
  return item.save();
}
/** @param {User} user */
export function named(user) {
  class User { save() { return false; } }
  return user.save();
}
/** @param {Item[][]} items */
export function matrix(items) { return items[0][0].save(); }
/** @param {Array<Item[]>} items */
export function generic(items) { return items[0][0].save(); }`,
  };
  const save = [
    'alias',
    'copied',
    'entries',
    'indexed',
    'many',
    'readonly',
    'shadow',
    'typed',
    'wrapped',
    'scope.inner@46:2',
    'body',
    'named',
    'matrix',
    'generic',
  ];
  const grant = ['member', 'selected', 'local'];
  await assertCachedCalls(
    files,
    [
      ...save.map((name) => `Function:app.js:${name} -> Method:people.js:User.save#0`),
      ...grant.map((name) => `Function:app.js:${name} -> Method:roles.ts:Admin.grant#0`),
      'File:app.js -> Class:people.js:User',
      'Function:app.js:wrapped -> Function:app.js:get',
    ],
    ({ repoPath, graph, usedWorkerPool }) => {
      const uses = Array.from(graph.iterRelationshipsByType('USES'), (edge) => edge.id);
      assert.deepEqual(
        uses.filter((id) => id.startsWith('rel:USES:TypeAlias:app.js:')).sort(compareCodeUnits),
        [
          'rel:USES:TypeAlias:app.js:Context->Class:roles.ts:Admin:8:14:8:19',
          'rel:USES:TypeAlias:app.js:Context->TypeAlias:app.js:Item:10:14:10:18',
          'rel:USES:TypeAlias:app.js:Context->TypeAlias:app.js:Item:9:10:9:14',
          'rel:USES:TypeAlias:app.js:Item->Class:people.js:User:3:14:3:18',
          'rel:USES:TypeAlias:app.js:Items->TypeAlias:app.js:Item:5:14:5:18',
          'rel:USES:TypeAlias:app.js:Saved->TypeAlias:app.js:Item:4:14:4:18',
        ],
      );
      assert.ok(
        uses.includes('rel:USES:Function:app.js:indexed->TypeAlias:app.js:Item:22:12:22:16'),
      );
      assert.ok(
        uses.includes('rel:USES:Function:app.js:readonly->TypeAlias:app.js:Item:26:26:26:30'),
      );
      assert.ok(
        uses.includes('rel:USES:Function:app.js:generic->TypeAlias:app.js:Item:61:18:61:22'),
      );
      const accesses = Array.from(graph.iterRelationshipsByType('ACCESSES'), (edge) => edge.id);
      assert.deepEqual(accesses.sort(compareCodeUnits), [
        'rel:ACCESSES:Function:app.js:copied->Property:app.js:Context.entry:read:17:37:17:46',
        'rel:ACCESSES:Function:app.js:entries->Property:app.js:Context.items:read:19:38:19:47',
        'rel:ACCESSES:Function:app.js:get->Const:app.js:current:read:41:24:41:31',
        'rel:ACCESSES:Function:app.js:local->Property:app.js:Context.admin:read:36:9:36:18',
        'rel:ACCESSES:Function:app.js:member->Property:app.js:Context.admin:read:15:37:15:46',
        'rel:ACCESSES:Function:app.js:selected->Property:app.js:Context.admin:read:21:40:21:53',
      ]);
      const fields = Array.from(graph.iterRelationshipsByType('HAS_PROPERTY'), (edge) => edge.id);
      assert.deepEqual(
        fields.sort(compareCodeUnits),
        ['admin', 'entry', 'items'].map(
          (name) => 'HAS_PROPERTY:TypeAlias:app.js:Context->Property:app.js:Context.' + name,
        ),
      );
      if (!usedWorkerPool) return;
      const names = new Set(['save', 'grant']);
      const reference = javascriptReport({ root: repoPath, files: Object.keys(files), names });
      assert.deepEqual(reference.diagnostics, []);
      assert.equal(reference.publishedCalls.length, 17);
      comparePublishedCalls(reference.publishedCalls, locatedCalls(graph, names), []);
    },
  );
});

it('does not use unrelated exports for unresolved JSDoc aliases or properties', async () => {
  const files = {
    'app.js': `/** @typedef {Other} Item */
/** @param {Item} x */
export function read(x){return x.save();}
/** @param {Item[]} xs */
export function list(xs){return xs[0].save();}
/**
 * @typedef {Object} Ctx
 * @property {Other} admin
 * @property {Valid[]} users
 */
/** @param {Ctx} ctx */
export function access(ctx) { return ctx.admin.grant(); }
class User { save() {} }
/** @typedef {User} Valid */
/** @param {Ctx} ctx */
export function missingIndex(ctx) { return ctx.users.save(); }
/** @param {Ctx} ctx */
export function unknownName(ctx) { return ctx.users[0].grant(); }`,
    'decoy.js': `export class Other { save(){return false;} grant(){return false;} }
export class Item { save(){return false;} }
export class Ctx { admin = new Other(); }`,
  };
  await assertCachedCalls(
    files,
    ['Class:decoy.js:Ctx -> Class:decoy.js:Other'],
    ({ repoPath, graph, usedWorkerPool }) => {
      for (const edge of graph.iterRelationshipsByType('USES'))
        assert.ok(!edge.targetId.includes(':decoy.js:'));
      if (!usedWorkerPool) return;
      const reference = javascriptReport({
        root: repoPath,
        files: Object.keys(files),
        names: new Set(),
      });
      assert.deepEqual(reference.diagnostics, [
        'app.js:1:14 TS2304',
        'app.js:8:14 TS2304',
        'app.js:16:53 TS2339',
        'app.js:18:55 TS2339',
      ]);
    },
  );
});

it('checks inferred generator elements against checkJs and replays the same calls', async () => {
  await assertCachedCalls(
    {
      'app.js': `class User { save() {} }
class Decoy { save() {} }
function* users() { yield new User(); }
async function* stream() { yield new User(); }
export function sync() { for (const item of users()) item.save(); }
export async function asyncItems() { for await (const item of stream()) item.save(); }
/** @returns {Generator<Decoy>} */
function* reported() { yield new User(); }
export function declared() { for (const item of reported()) item.save(); }`,
    },
    [
      'Function:app.js:users -> Class:app.js:User',
      'Function:app.js:stream -> Class:app.js:User',
      'Function:app.js:sync -> Function:app.js:users',
      'Function:app.js:asyncItems -> Function:app.js:stream',
      'Function:app.js:sync -> Method:app.js:User.save#0',
      'Function:app.js:asyncItems -> Method:app.js:User.save#0',
      'Function:app.js:reported -> Class:app.js:User',
      'Function:app.js:declared -> Function:app.js:reported',
      'Function:app.js:declared -> Method:app.js:Decoy.save#0',
    ],
    ({ repoPath, graph, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const names = new Set(['save']);
      const report = javascriptReport({ root: repoPath, files: ['app.js'], names });
      assert.deepEqual(report.diagnostics, []);
      assert.equal(report.publishedCalls.length, 3);
      comparePublishedCalls(report.publishedCalls, locatedCalls(graph, names), []);
    },
  );
});

it('keeps inferred generator items off iterator objects and terminal returns', async () => {
  await assertCachedCalls(
    {
      'app.js': `class User { save() {} }
function* users() { yield new User(); }
export function direct() { users().save(); }
function* empty() { return new User(); }
export function done() { for (const item of empty()) item.save(); }
export function read() { for (const item of users()) item.save(); }`,
    },
    [
      'Function:app.js:users -> Class:app.js:User',
      'Function:app.js:empty -> Class:app.js:User',
      'Function:app.js:direct -> Function:app.js:users',
      'Function:app.js:done -> Function:app.js:empty',
      'Function:app.js:read -> Function:app.js:users',
      'Function:app.js:read -> Method:app.js:User.save#0',
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      const report = javascriptReport({
        root: repoPath,
        files: ['app.js'],
        names: new Set(['save']),
      });
      assert.deepEqual(report.diagnostics, ['app.js:3:35 TS2339', 'app.js:5:58 TS2339']);
      assert.deepEqual(
        report.sites
          .map(({ start, status }) => [start, status])
          .sort(([a], [b]) => compareCodeUnits(a, b)),
        [
          ['3:27', 'rejected'],
          ['5:53', 'rejected'],
          ['6:53', 'resolved'],
        ],
      );
    },
  );
});

it('keeps JSDoc template shadows across intervening comments', async () => {
  await assertCachedCalls(
    {
      'app.js': `class User {read(){}}
/** @template User @param {User} x */ // note
function f(x) {}
/** @template User @param {User} x */ /* note */
export function g(x) {}
/** @template User @param {User[]} x */ // note
function h(x) {}
/** @param {User} x */ // note
export function exact(x) {x.read()}
/** @template User */ /** @param {User} x */
function newer(x) {}
/** @param {User} x */ /* note */
function tail(x) {}`,
    },
    ['Function:app.js:exact -> Method:app.js:User.read#0'],
    ({ graph }) => {
      const uses = Array.from(graph.iterRelationshipsByType('USES'), (edge) => edge.id);
      uses.sort(compareCodeUnits);
      assert.deepEqual(uses, [
        'rel:USES:Function:app.js:exact->Class:app.js:User:8:12:8:16',
        'rel:USES:Function:app.js:newer->Class:app.js:User:10:34:10:38',
        'rel:USES:Function:app.js:tail->Class:app.js:User:12:12:12:16',
      ]);
    },
  );
});

it('keeps example imports out of JSDoc array receiver scope', async () => {
  const parameter = '/** @param {User[]} users */';
  const sources = {
    'inline.js': "/** Example `@import { User } from './types.js'` */\n" + parameter,
    'fenced.js':
      "/** Example\n * ```js\n * @import { Other as User } from './types.js'\n * ```\n */\n" +
      parameter,
    'alias.js': '/** Example `@typedef {string} User in a snippet` */\n' + parameter,
    'template.js': '/** @param {User[]} users Example `@template User` */',
    'word.js': "/** Example x@import { User } from './types.js' */\n" + parameter,
    'ticks.js': "/** Example ``@import { User } from './types.js'`` */\n" + parameter,
    'textAlias.js': '/** Example x@typedef {string} User */\n' + parameter,
    'textCallback.js': '/** Example .@callback User */\n' + parameter,
    'textParameter.js': '/** @param {User[]} users Example x@template User */',
    'classExample.js':
      '/** Example `@template T` */\nconst Array = class {};\n/** @param {Array<User>} users */',
  };
  const files: Record<string, string> = {
    'types.js': 'export class User { save() {} } export { User as Other }',
  };
  const calls: string[] = [];
  for (const [file, comment] of Object.entries(sources)) {
    files[file] = `class User { save() {} }
${comment}
export function read(users) { users[0].save() }`;
    calls.push('Function:' + file + ':read -> Method:' + file + ':User.save#0');
  }
  await assertCachedCalls(files, calls);
});

it('keeps TypeScript JSDoc backtick state and declines duplicate return tags', async () => {
  const fn = 'Function:doc.js:';
  const good = 'Method:doc.js:Good.run#0';
  await assertCachedCalls(
    {
      'doc.js': `class Good { run() {} }
class Bogus { run() {} }
/** Example \`a \`\` @param {Bogus} x b\` @param {Good} x */
export function use(x) { x.run(); }
/** \`\`\`\` \`\`\`\` @param {Bogus} x
 * @param {Good} x */
export function even(x) { x.run(); }
/** \`\`\`\` \`\`\` @param {Good} x */
export function odd(x) { x.run(); }
/** \`\`\`\`md
 * \`\`\`js
 * @param {Good} x
 * \`\`\`
 * \`\`\`\` */
export function nested(x) { x.run(); }
/** Example \`a \`\` @returns {Bogus} b\` @returns {Good} */
export function get() { throw 0; }
/** Example \`\` @returns {Good} \`\` */
export function visible() { throw 0; }
/** Example \`\` @returns {Bogus} \`\` @returns {Good} */
export function conflict() { throw 0; }
export function read() { get().run(); visible().run(); conflict().run(); }`,
    },
    [
      fn + 'use -> ' + good,
      fn + 'even -> ' + good,
      fn + 'odd -> ' + good,
      fn + 'nested -> ' + good,
      fn + 'read -> ' + fn + 'get',
      fn + 'read -> ' + fn + 'visible',
      fn + 'read -> ' + fn + 'conflict',
      fn + 'read -> ' + good,
      fn + 'read -> ' + good,
    ],
    ({ repoPath, usedWorkerPool }) => {
      if (!usedWorkerPool) return;
      // checkJs recognizes @param after the shorter closing run in nested().
      const report = javascriptReport({
        root: repoPath,
        files: ['doc.js'],
        names: new Set(['run']),
      });
      assert.deepEqual(report.diagnostics, ['doc.js:20:36 TS1223']);
      assert.deepEqual(
        report.publishedCalls.filter(({ caller }) => caller === 'doc.js#15:7'),
        [
          {
            file: 'doc.js',
            start: '15:28',
            end: '15:35',
            caller: 'doc.js#15:7',
            target: 'doc.js#1:13',
            member: true,
          },
        ],
      );
    },
  );
});

it('binds compact JSDoc tags and ignores tag-like text inside words', async () => {
  const fn = 'Function:tags.js:';
  const owner = 'Class:tags.js:Good';
  const run = 'Method:tags.js:Good.run#0';
  await assertCachedCalls(
    {
      'tags.js': `class Good { run() {} }
class Bogus { run() {} }
/** @param{Good}value */
export function compact(value) { value.run(); }
/** @arg{Good} value */
export function alias(value) { value.run(); }
/** @argument {Good}value */
export function full(value) { value.run(); }
/** x@param {Bogus} value @param {Good} value */
export function email(value) { value.run(); }
/** @returns{Good} */
export function get() { throw 0; }
/** @return{Good} */
export function singular() { throw 0; }
/** x@returns {Bogus} */
export function prose() { throw 0; }
/** \`\` @type {Bogus} \`\` @type {Good} */
export let uncertain;
export function read() { get().run(); singular().run(); prose().run(); uncertain.run(); }`,
    },
    [
      ...['compact', 'alias', 'full', 'email'].map((name) => fn + name + ' -> ' + run),
      ...['get', 'singular', 'prose'].map((name) => fn + 'read -> ' + fn + name),
      fn + 'read -> ' + run,
      fn + 'read -> ' + run,
    ],
    ({ graph }) => {
      const uses = Array.from(graph.iterRelationshipsByType('USES'))
        .filter(({ sourceId }) => sourceId.startsWith(fn))
        .map(({ id }) => id);
      assert.deepEqual(
        uses.sort(),
        [
          'compact->' + owner + ':3:11:3:15',
          'alias->' + owner + ':5:9:5:13',
          'full->' + owner + ':7:15:7:19',
          'email->' + owner + ':9:34:9:38',
          'get->' + owner + ':11:13:11:17',
          'singular->' + owner + ':13:12:13:16',
        ]
          .map((key) => 'rel:USES:' + fn + key)
          .sort(),
      );
    },
  );
});

it('uses real JSDoc tags after inline and fenced examples', async () => {
  const method = 'Method:doc.js:Good.run#0';
  const fn = 'Function:doc.js:';
  await assertCachedCalls(
    {
      'doc.js': `class Good { run(){return 1} }
class Bogus { run(){return 2} }
/** See \`a @type {Bogus}\` as a label. */
export let untyped = 0;
/** See \`a @type {Bogus}\`. @type {Good} */
export let chosen;
/** See \`a @param {Bogus} user\`. @param {Good} user */
export function use(user){return user.run()}
/** See \`a @returns {Bogus}\`. @returns {Good} */
export function get(){return new Good()}
/** Example:
 * \`\`\`
 * @type {Bogus}
 * \`\`\`
 * @type {Good}
 */
export let fenced;
export function test(){return chosen.run() + get().run() + fenced.run();}`,
    },
    [
      fn + 'use -> ' + method,
      fn + 'get -> Class:doc.js:Good',
      fn + 'test -> ' + fn + 'get',
      fn + 'test -> ' + method,
      fn + 'test -> ' + method,
      fn + 'test -> ' + method,
    ],
    ({ graph }) => {
      const uses = Array.from(graph.iterRelationshipsByType('USES'), ({ id }) => id);
      assert.deepEqual(
        uses.sort(),
        [
          'rel:USES:File:doc.js->Class:doc.js:Good:5:34:5:38',
          'rel:USES:File:doc.js->Class:doc.js:Good:15:10:15:14',
          'rel:USES:' + fn + 'use->Class:doc.js:Good:7:41:7:45',
          'rel:USES:' + fn + 'get->Class:doc.js:Good:9:40:9:44',
        ].sort(),
      );
    },
  );
});

// ---------------------------------------------------------------------------
// JavaScript constructor-inferred type resolution: const user = new User()
// ---------------------------------------------------------------------------

describe('JavaScript constructor-inferred type resolution', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'javascript-constructor-type-inference'),
      () => {},
    );
  }, 60000);

  it('detects User and Repo classes, both with save methods', () => {
    expect(getNodesByLabel(result, 'Class')).toContain('User');
    expect(getNodesByLabel(result, 'Class')).toContain('Repo');
    const saveMethods = getNodesByLabel(result, 'Method').filter((m) => m === 'save');
    expect(saveMethods).toHaveLength(2);
  });

  it('resolves user.save() to src/user.js via constructor-inferred type', () => {
    const calls = getRelationships(result, 'CALLS');
    const userSave = calls.find((c) => c.target === 'save' && c.targetFilePath === 'src/user.js');
    expect(userSave).toBeDefined();
    expect(userSave!.source).toBe('processEntities');
  });

  it('resolves repo.save() to src/repo.js via constructor-inferred type', () => {
    const calls = getRelationships(result, 'CALLS');
    const repoSave = calls.find((c) => c.target === 'save' && c.targetFilePath === 'src/repo.js');
    expect(repoSave).toBeDefined();
    expect(repoSave!.source).toBe('processEntities');
  });

  it('emits exactly 2 save() CALLS edges (one per receiver type)', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCalls = calls.filter((c) => c.target === 'save');
    expect(saveCalls).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
// JavaScript return type inference via JSDoc @returns annotation
// ---------------------------------------------------------------------------

describe('JavaScript return type inference via JSDoc @returns annotation', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'js-jsdoc-return-type'), () => {});
  }, 60000);

  it('detects User and Repo classes with save methods', () => {
    expect(getNodesByLabel(result, 'Class')).toContain('User');
    expect(getNodesByLabel(result, 'Class')).toContain('Repo');
  });

  it('resolves user.save() to User#save via JSDoc @returns {User}', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processUser' && c.targetFilePath.includes('user.js'),
    );
    expect(saveCall).toBeDefined();
    // Negative: must NOT resolve to Repo#save
    const wrongCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processUser' && c.targetFilePath.includes('repo.js'),
    );
    expect(wrongCall).toBeUndefined();
  });

  it('resolves repo.save() to Repo#save via JSDoc @returns {Repo}', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processRepo' && c.targetFilePath.includes('repo.js'),
    );
    expect(saveCall).toBeDefined();
    // Negative: must NOT resolve to User#save
    const wrongCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processRepo' && c.targetFilePath.includes('user.js'),
    );
    expect(wrongCall).toBeUndefined();
  });

  it('resolves user.save() via JSDoc @param {User} in handleUser()', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'handleUser' && c.targetFilePath.includes('user.js'),
    );
    expect(saveCall).toBeDefined();
    // Negative: must NOT resolve to Repo#save
    const wrongCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'handleUser' && c.targetFilePath.includes('repo.js'),
    );
    expect(wrongCall).toBeUndefined();
  });

  it('resolves repo.save() via JSDoc @param {Repo} in handleRepo()', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'handleRepo' && c.targetFilePath.includes('repo.js'),
    );
    expect(saveCall).toBeDefined();
    // Negative: must NOT resolve to User#save
    const wrongCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'handleRepo' && c.targetFilePath.includes('user.js'),
    );
    expect(wrongCall).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// JavaScript async return type inference via JSDoc @returns {Promise<User>}
// Verifies that wrapper generics (Promise) are unwrapped to the inner type.
// ---------------------------------------------------------------------------

describe('JavaScript async return type inference via JSDoc @returns {Promise<User>}', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'js-jsdoc-async-return-type'), () => {});
  }, 60000);

  it('detects User and Repo classes with save methods', () => {
    expect(getNodesByLabel(result, 'Class')).toContain('User');
    expect(getNodesByLabel(result, 'Class')).toContain('Repo');
  });

  it('resolves user.save() to User#save via @returns {Promise<User>} unwrapping', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processUser' && c.targetFilePath.includes('user.js'),
    );
    expect(saveCall).toBeDefined();
    // Negative: must NOT resolve to Repo#save
    const wrongCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processUser' && c.targetFilePath.includes('repo.js'),
    );
    expect(wrongCall).toBeUndefined();
  });

  it('resolves repo.save() to Repo#save via @returns {Promise<Repo>} unwrapping', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processRepo' && c.targetFilePath.includes('repo.js'),
    );
    expect(saveCall).toBeDefined();
    // Negative: must NOT resolve to User#save
    const wrongCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processRepo' && c.targetFilePath.includes('user.js'),
    );
    expect(wrongCall).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// JavaScript qualified return type: @returns {Promise<models.User>}
// Verifies that dot-qualified names inside generics are not corrupted.
// ---------------------------------------------------------------------------

describe('JavaScript qualified return type via JSDoc @returns {Promise<models.User>}', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(
      path.join(FIXTURES, 'js-jsdoc-qualified-return-type'),
      () => {},
    );
  }, 60000);

  it('resolves user.save() to User#save despite qualified return type', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processUser' && c.targetFilePath.includes('user.js'),
    );
    expect(saveCall).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// JavaScript call-result variable binding (Phase 9) via JSDoc @returns
// ---------------------------------------------------------------------------

describe('JavaScript call-result variable binding (Tier 2b)', () => {
  let result: PipelineResult;

  beforeAll(async () => {
    result = await runPipelineFromRepo(path.join(FIXTURES, 'js-call-result-binding'), () => {});
  }, 60000);

  it('resolves user.save() to User#save via call-result binding with JSDoc', () => {
    const calls = getRelationships(result, 'CALLS');
    const saveCall = calls.find(
      (c) =>
        c.target === 'save' && c.source === 'processUser' && c.targetFilePath.includes('models'),
    );
    expect(saveCall).toBeDefined();
  });
});

it('keeps an inner class ahead of an outer JSDoc typedef for arrays and references', async () => {
  await assertCachedCalls(
    {
      'app.js': `/** @typedef {string} User */
export function outer() {
  class User { save(){} }
  /** @param {User[]} users */
  function inner(users){ return users[0].save(); }
  /** @param {User} user */
  function one(user){ return user.save(); }
}
export function other() {
  const User = { save() {} };
  /** @param {User[]} users */
  function read(users) { return users[0].trim(); }
}`,
    },
    [
      'Function:app.js:outer.inner@4:2 -> Method:app.js:User.save#0',
      'Function:app.js:outer.one@6:2 -> Method:app.js:User.save#0',
    ],
    ({ graph }) => {
      const owners = Array.from(graph.iterRelationshipsByType('USES'), (edge) => edge.id).filter(
        (id) => id.includes('->Class:app.js:User:'),
      );
      assert.deepEqual(owners.sort(compareCodeUnits), [
        'rel:USES:Function:app.js:outer.inner@4:2->Class:app.js:User:4:14:4:18',
        'rel:USES:Function:app.js:outer.one@6:2->Class:app.js:User:6:14:6:18',
      ]);
    },
  );
});
