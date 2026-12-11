/**
 * PHP: a function body never sees the variables of the code around it (#4483).
 *
 * `$x = new GlobalCls();` at file level is not the `$x` of any function,
 * method or closure in the file: a callable reaches it only through
 * `global $x`, a closure only copies it with `use ($x)`, and an arrow function
 * reads the enclosing variables by value. The lexical walk used to climb from a
 * callable that leaves `$x` untyped (a foreach over an untyped array, a bare
 * read) to the file-level binding, so `$x->after()` resolved to `GlobalCls`.
 *
 * `GlobalCls` and `Shadow` declare the same method names, so a row that picks
 * the wrong owner swaps a target instead of dropping it.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getRelationships,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
} from './helpers.js';
import { cleanupTempDirSync } from '../../helpers/test-db.js';

const FILE = 'app.php';
const SOURCE = `<?php
class GlobalCls { public function before() {} public function after() {} public function inside() {} }
class Shadow { public function before() {} public function after() {} public function inside() {} }
$x = new GlobalCls();
function loopLocal(array $xs) { foreach ($xs as $x) { $x->inside(); } $x->after(); }
function bareRead() { $x->after(); }
function declaredGlobal() { global $x; $x->after(); }
function ownLocal() { $x = new Shadow(); $x->after(); }
function closureUse() { $x = new Shadow(); $f = function () use ($x) { $x->inside(); }; }
function closureNoUse() { $x = new Shadow(); $f = function () { $x->inside(); }; }
function arrowReads() { $x = new Shadow(); $g = fn() => $x->before(); }
class Holder { public function method() { $x->after(); } }
$top = function () use ($x) { $x->inside(); };
$arrow = fn() => $x->before();
`;

interface Row {
  readonly name: string;
  readonly callerId: string;
  /** Every distinct method target on the fixture's classes, sorted. */
  readonly targets: readonly string[];
}

const fn = (name: string) => `Function:${FILE}:${name}`;

const ROWS: readonly Row[] = [
  {
    name: 'an untyped loop variable never reads the file-level variable',
    callerId: fn('loopLocal'),
    targets: [],
  },
  {
    name: 'a bare read never reads the file-level variable',
    callerId: fn('bareRead'),
    targets: [],
  },
  {
    name: 'a method never reads the file-level variable',
    callerId: `Method:${FILE}:Holder.method#0`,
    targets: [],
  },
  {
    name: 'a closure without use never reads the enclosing variable',
    callerId: fn('closureNoUse.$f@9:45'),
    targets: [],
  },
  // Controls: the ways PHP does reach an outer variable.
  {
    name: 'global reaches the file-level variable',
    callerId: fn('declaredGlobal'),
    targets: ['GlobalCls.after'],
  },
  { name: 'an own local keeps its type', callerId: fn('ownLocal'), targets: ['Shadow.after'] },
  {
    name: 'use copies the enclosing variable',
    callerId: fn('closureUse.$f@8:43'),
    targets: ['Shadow.inside'],
  },
  {
    name: 'an arrow function reads the enclosing variable',
    callerId: fn('arrowReads.$g@10:43'),
    targets: ['Shadow.before'],
  },
  {
    name: 'a file-level closure uses the file-level variable',
    callerId: fn('$top'),
    targets: ['GlobalCls.inside'],
  },
  {
    name: 'a file-level arrow function reads it',
    callerId: fn('$arrow'),
    targets: ['GlobalCls.before'],
  },
];

describe('PHP callables reach outer variables only by PHP capture rules (#4483)', () => {
  let result: PipelineResult | undefined;

  beforeAll(async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-php-outer-vars-'));
    try {
      writeFixtureRepo(dir, { [FILE]: SOURCE });
      result = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
    } finally {
      cleanupTempDirSync(dir);
    }
  }, 120000);

  function methodTargets(callerId: string): string[] {
    if (result === undefined) throw new Error('pipeline did not run');
    expect(result.graph.getNode(callerId)).toBeDefined();
    return [
      ...new Set(
        getRelationships(result, 'CALLS')
          .filter((edge) => edge.rel.sourceId === callerId)
          .map((edge) => /^Method:app\.php:((?:GlobalCls|Shadow)\.\w+)#0$/.exec(edge.rel.targetId))
          .filter((match): match is RegExpExecArray => match !== null)
          .map((match) => match[1]!),
      ),
    ].sort();
  }

  for (const row of ROWS) {
    it(row.name, () => {
      expect(methodTargets(row.callerId)).toEqual(row.targets);
    });
  }
});
