import assert from 'node:assert/strict';
import { compareCodeUnits } from '../../compare.mjs';
import { describe, it } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runPipelineFromRepo } from '../../../../dist/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../../../dist/types/pipeline.js';

function createGoRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'go-multi-name-worker-'));
  fs.writeFileSync(path.join(dir, 'go.mod'), 'module example.com/multi\n\ngo 1.22\n');
  fs.writeFileSync(
    path.join(dir, 'main.go'),
    [
      'package main',
      '',
      'const X, Y int = 1, 2',
      'var a, b string',
      '',
      'var (',
      '  c, d bool',
      ')',
      '',
      'type Point struct { Px, py int }',
      '',
      'func main() {}',
      '',
    ].join('\n'),
  );
  return dir;
}

async function runWorker(): Promise<PipelineResult> {
  const dir = createGoRepo();
  try {
    return await runPipelineFromRepo(dir, () => {}, { skipGraphPhases: true, workerPoolSize: 2 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function collectMetadata(result: PipelineResult): Map<string, Record<string, unknown>> {
  const metadata = new Map<string, Record<string, unknown>>();
  result.graph.forEachNode((node) => {
    if (node.label === 'Const' || node.label === 'Variable' || node.label === 'Property') {
      metadata.set(`${node.label}:${node.properties.name}`, node.properties);
    }
  });
  return metadata;
}

describe('Go multi-name declaration metadata in worker parsing', () => {
  it('emits every const and var name with metadata on the worker path', async () => {
    const worker = await runWorker();

    assert.equal(worker.usedWorkerPool, true);

    const workerMetadata = collectMetadata(worker);

    // #2032: every name in a multi-name declaration must be emitted (not just the
    // first). The original test cross-checked this against a sequential run; on
    // the worker-pool-only pipeline (#1983, sequential parser removed) we assert
    // the full key set directly.
    assert.deepEqual(
      [...workerMetadata.keys()].sort(compareCodeUnits),
      [
        'Const:X',
        'Const:Y',
        'Property:Px',
        'Property:py',
        'Variable:a',
        'Variable:b',
        'Variable:c',
        'Variable:d',
      ].sort(compareCodeUnits),
    );
    assert.partialDeepStrictEqual(workerMetadata.get('Const:X'), {
      declaredType: 'int',
      isConst: true,
      isMutable: false,
      scope: 'module',
    });
    assert.partialDeepStrictEqual(workerMetadata.get('Const:Y'), {
      declaredType: 'int',
      isConst: true,
      isMutable: false,
      scope: 'module',
    });
    assert.partialDeepStrictEqual(workerMetadata.get('Variable:a'), {
      declaredType: 'string',
      isMutable: true,
      scope: 'module',
    });
    assert.partialDeepStrictEqual(workerMetadata.get('Variable:b'), {
      declaredType: 'string',
      isMutable: true,
      scope: 'module',
    });
    assert.partialDeepStrictEqual(workerMetadata.get('Variable:c'), {
      declaredType: 'bool',
      isMutable: true,
      scope: 'module',
    });
    assert.partialDeepStrictEqual(workerMetadata.get('Variable:d'), {
      declaredType: 'bool',
      isMutable: true,
      scope: 'module',
    });
    assert.partialDeepStrictEqual(workerMetadata.get('Property:Px'), { declaredType: 'int' });
    assert.partialDeepStrictEqual(workerMetadata.get('Property:py'), { declaredType: 'int' });
  });
});
