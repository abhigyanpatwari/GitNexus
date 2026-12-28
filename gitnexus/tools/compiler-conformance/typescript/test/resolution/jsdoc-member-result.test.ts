import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { assertCachedCalls } from '../../../support/cached-calls.js';
import { writeFixtureRepo } from '../../../support/fixtures.js';
import { compareProject } from '../../check.mjs';

test('attributes JSDoc alias targets and property types to their own declarations', async (t) => {
  const files = {
    'model.js': `export class User { save() { return true; } }
export class Admin { grant() { return true; } }`,
    'gaps.js': `import { User, Admin } from './model.js';

/** @typedef {User} UserAlias */
/** @param {UserAlias} u */
export function viaAlias(u) { class User { save() {} } return u.save(); }

/**
 * @typedef {Object} Ctx
 * @property {Admin} admin
 */
/** @param {Ctx} ctx */
export function viaTypedef(ctx) { class Admin { grant() {} } return ctx.admin.grant(); }

/** @param {User} u */
export function control(u) { return u.save(); }`,
  };
  const root = mkdtempSync(path.join(os.tmpdir(), 'gitnexus-jsdoc-owner-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const compilerOptions = {
    allowJs: true,
    checkJs: true,
    strict: true,
    noEmit: true,
    target: 'ES2022',
    module: 'ESNext',
    types: [],
  };
  writeFixtureRepo(root, { ...files, 'tsconfig.json': JSON.stringify({ compilerOptions }) });
  const { counts } = await compareProject(root, { workerPoolSize: 1 });
  assert.equal(counts.CALLS, 3);
  assert.equal(counts.USES, 5);
  await assertCachedCalls(
    files,
    [
      'Function:gaps.js:control -> Method:model.js:User.save#0',
      'Function:gaps.js:viaAlias -> Method:model.js:User.save#0',
      'Function:gaps.js:viaTypedef -> Method:model.js:Admin.grant#0',
    ],
    ({ graph }) => {
      const uses = Array.from(graph.iterRelationshipsByType('USES'), (edge) => edge.id).sort();
      assert.deepEqual(uses, [
        'rel:USES:Function:gaps.js:control->Class:model.js:User:14:12:14:16',
        'rel:USES:Function:gaps.js:viaAlias->TypeAlias:gaps.js:UserAlias:4:12:4:21',
        'rel:USES:Function:gaps.js:viaTypedef->TypeAlias:gaps.js:Ctx:11:12:11:15',
        'rel:USES:TypeAlias:gaps.js:Ctx->Class:model.js:Admin:9:14:9:19',
        'rel:USES:TypeAlias:gaps.js:UserAlias->Class:model.js:User:3:14:3:18',
      ]);
    },
  );
});

test('written types take precedence over the selected factory result in case.js', async () => {
  const source = `class Static { run() { return 1; } }
class Instance { run() { return 2; } }
export class Factory {
  create() { return new Instance(); }
  static create() { return new Static(); }
}
class Declared { run() { return 4; } }
export function tight() {
  /** @type{Declared} */
  const value = Factory.create();
  return value.run();
}
export function bare() {
  /** @type Declared */
  const value = Factory.create();
  return value.run();
}
export function erased() {
  /** @type {any} */
  const value = Factory.create();
  return value.run();
}
export function inferred() {
  const value = Factory.create();
  return value.run();
}`;
  const shared = 'Method:case.js:Factory.create#0@5:2';
  await assertCachedCalls(
    { 'case.js': source },
    [
      'Method:case.js:Factory.create#0@4:2 -> Class:case.js:Instance',
      shared + ' -> Class:case.js:Static',
      ...['tight', 'bare', 'erased', 'inferred'].map(
        (name) => 'Function:case.js:' + name + ' -> ' + shared,
      ),
      'Function:case.js:tight -> Method:case.js:Declared.run#0',
      'Function:case.js:bare -> Method:case.js:Declared.run#0',
      'Function:case.js:inferred -> Method:case.js:Static.run#0',
    ],
    ({ graph }) => {
      assert.equal(graph.getNode(shared)?.properties.startLine, 4);
      assert.equal(graph.getNode('Method:case.js:Factory.create#0@4:2')?.properties.startLine, 3);
    },
  );
});
