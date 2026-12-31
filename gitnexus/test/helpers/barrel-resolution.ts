import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { getRelationships, getResolutionOutcomes, writeFixtureRepo } from './resolution-graph.js';
import type { ResolutionTests } from './resolution-matrix.js';

export function runBarrelFixture(runPipelineFromRepo: ResolutionTests['runPipelineFromRepo']) {
  return async function run(name: string, files: Record<string, string>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gn-3182-${name}-`));
    try {
      writeFixtureRepo(dir, files);
      const result = await runPipelineFromRepo(dir, () => {});
      const calls = getRelationships(result, 'CALLS')
        .filter(
          (e) => e.sourceFilePath.endsWith('caller.ts') || e.sourceFilePath.endsWith('caller.js'),
        )
        .map((e) => ({
          target: e.target,
          targetId: e.rel.targetId,
          targetFile: path.basename(e.targetFilePath),
          confidence: e.rel.confidence,
          reason: e.rel.reason,
        }))
        .sort(
          (a, b) => a.target.localeCompare(b.target) || a.targetFile.localeCompare(b.targetFile),
        );
      return { calls, outcomes: getResolutionOutcomes(result) };
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  };
}
