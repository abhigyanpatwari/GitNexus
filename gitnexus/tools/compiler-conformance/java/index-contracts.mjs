import { runInSequence } from '../../../test/helpers/run-in-sequence.mjs';
import { compareCodeUnits } from '../compare.mjs';
import {
  copyResolutionProject,
  getRelationships,
  getResolutionOutcomes,
  runPipelineFromRepo,
} from './graph-observations.mjs';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** javac attributes `save()` only at these callers; at every other site the index operand is invalid. */
const projects = {
  'index-expressions': [
    'goodBoundCast',
    'goodBoxCast',
    'goodCall',
    'goodEnumField',
    'goodLength',
    'rightBox',
    'rightNeg',
    'validCast',
    'validHex',
  ],
  'index-literal-range': [],
};

async function verifyIndexOperands(name, accepted) {
  const root = mkdtempSync(path.join(tmpdir(), 'gitnexus-java-index-operands-'));
  try {
    copyResolutionProject(root, name);
    const source = readFileSync(path.join(root, 'Keys.java'), 'utf8');
    const result = await runPipelineFromRepo(root, () => {}, {
      workerPoolSize: 1,
      skipGraphPhases: true,
    });
    const calls = getRelationships(result, 'CALLS').filter((edge) => edge.target === 'save');
    assert.deepEqual(
      calls.map((edge) => edge.source).sort(compareCodeUnits),
      accepted,
      name + ' callers of save',
    );
    const refused = new Set(
      getResolutionOutcomes(result).flatMap((outcome) =>
        outcome.kind === 'suppressed' &&
        outcome.filePath === 'Keys.java' &&
        outcome.name === 'save' &&
        outcome.siteKind === 'call' &&
        outcome.reason === 'receiver-unresolved'
          ? [outcome.range.startLine]
          : [],
      ),
    );
    for (const [i, line] of source.split('\n').entries()) {
      if (!/(?:\.|->)save\(\)/.test(line)) continue;
      const caller = /\b(\w+)\s*\(/.exec(line)?.[1];
      if (caller && !accepted.includes(caller))
        assert.ok(refused.has(i + 1), name + ' records a refusal for ' + caller);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

export async function checkIndexContracts() {
  // One pipeline at a time: the cases share a native database and process-wide settings.
  await runInSequence(Object.entries(projects), ([name, accepted]) =>
    verifyIndexOperands(name, accepted),
  );
}
