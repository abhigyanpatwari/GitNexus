/**
 * Swift: a backticked spelling of a parameter's name is the same name (#4483).
 *
 * `` `x` `` and `x` are one identifier, so `let `x` = User()` takes over the
 * parameter `_ x: Address` exactly like `let x = User()`: from the end of its
 * declaration on, never before it. The facts of the two spellings used to be
 * split apart separately and merged afterwards, so the later local's type
 * replaced the parameter's everywhere, including the earlier `x.before()`.
 *
 * `Address` and `User` declare the same method names, so a row that picks the
 * wrong owner swaps a target instead of dropping it.
 *
 * NOTE: Swift is an optional dependency; skipped when it is not installed.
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
import { optionalGrammarGate } from '../../helpers/optional-grammar.js';
import { SupportedLanguages } from 'gitnexus-shared';

const SOURCE = `
class Address { func before() {} func after() {} func inside() {} }
class User { func before() {} func after() {} func inside() {} }

func tickedLocal(_ x: Address) { x.before(); let \`x\` = User(); x.after() }
func tickedReads(_ x: Address) { \`x\`.before(); let \`x\` = User(); \`x\`.after() }
func tickedParam(_ \`x\`: Address) { x.before(); let x = User(); x.after() }
func tickedInBlock(_ x: Address, _ flag: Bool) { x.before(); if flag { let \`x\` = User(); x.inside() }; x.after() }
`;

interface Row {
  readonly name: string;
  readonly caller: string;
  /** Every distinct method target on the fixture's classes, sorted. */
  readonly targets: readonly string[];
}

const ROWS: readonly Row[] = [
  {
    name: 'a backticked local owns the name only after its declaration',
    caller: 'tickedLocal',
    targets: ['Address.before', 'User.after'],
  },
  {
    name: 'backticked reads follow the same spans',
    caller: 'tickedReads',
    targets: ['Address.before', 'User.after'],
  },
  {
    name: 'a plain local takes over a backticked parameter',
    caller: 'tickedParam',
    targets: ['Address.before', 'User.after'],
  },
  {
    name: 'a backticked local in a block owns the name only inside it',
    caller: 'tickedInBlock',
    targets: ['Address.after', 'Address.before', 'User.inside'],
  },
];

describe.skipIf(optionalGrammarGate(SupportedLanguages.Swift).skip)(
  'Swift backticked parameter shadowing (#4483)',
  () => {
    let result: PipelineResult | undefined;

    beforeAll(async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-swift-backtick-shadow-'));
      try {
        writeFixtureRepo(dir, { 'main.swift': SOURCE });
        result = await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true });
      } finally {
        cleanupTempDirSync(dir);
      }
    }, 120000);

    /** Distinct method targets on the fixture's classes called by one function, sorted. */
    function methodTargets(caller: string): string[] {
      if (result === undefined) throw new Error('pipeline did not run');
      const callerId = `Function:main.swift:${caller}`;
      expect(result.graph.getNode(callerId)).toBeDefined();
      return [
        ...new Set(
          getRelationships(result, 'CALLS')
            .filter((edge) => edge.rel.sourceId === callerId)
            .map((edge) =>
              /^Function:main\.swift:((?:Address|User)\.\w+)#0$/.exec(edge.rel.targetId),
            )
            .filter((match): match is RegExpExecArray => match !== null)
            .map((match) => match[1]!),
        ),
      ].sort();
    }

    for (const row of ROWS) {
      it(`${row.caller}: ${row.name}`, () => {
        expect(methodTargets(row.caller)).toEqual(row.targets);
      });
    }
  },
);
