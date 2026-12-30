import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PipelineOptions } from '../../src/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../src/types/pipeline.js';
import { getRelationships, writeFixtureRepo } from './resolution-graph.js';

export function createCallableFixtures(
  runPipelineFromRepo: typeof import('../../src/core/ingestion/pipeline.js').runPipelineFromRepo,
) {
  async function runSource(extension: string, source: string, options: PipelineOptions = {}) {
    return runSources({ [`main.${extension}`]: source }, options);
  }

  async function runSources(files: Record<string, string>, options: PipelineOptions = {}) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-callable-flow-'));
    try {
      writeFixtureRepo(root, files);
      return await runPipelineFromRepo(root, () => {}, { skipGraphPhases: true, ...options });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }

  return { runSource, runSources };
}

export function callableCallSiteLines(
  result: PipelineResult,
  source: string,
  target: string,
): number[] {
  return getRelationships(result, 'CALLS')
    .filter(
      (edge) =>
        edge.source === source &&
        edge.target === target &&
        edge.rel.reason === 'callable-value-flow',
    )
    .map((edge) =>
      Number(
        edge.rel.id
          .slice(edge.rel.id.lastIndexOf(edge.rel.targetId) + edge.rel.targetId.length)
          .match(/^:(\d+):\d+(?::\d+:\d+)?$/)?.[1],
      ),
    )
    .sort((left, right) => left - right);
}

export function callsFrom(
  result: PipelineResult,
  source: string,
): Array<{ target: string; reason: string }> {
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === source)
    .map((edge) => ({ target: edge.target, reason: edge.rel.reason ?? '' }));
}

export function callableTargetQualifiedNames(result: PipelineResult, source: string): string[] {
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === source && edge.rel.reason === 'callable-value-flow')
    .map((edge) => {
      const qualifiedName = result.graph.getNode(edge.rel.targetId)?.properties.qualifiedName;
      if (qualifiedName == null) return edge.target;
      if (typeof qualifiedName !== 'string') throw new Error('Expected a string qualified name');
      return qualifiedName;
    })
    .sort();
}

export function callableTargetIds(result: PipelineResult, source: string): string[] {
  return getRelationships(result, 'CALLS')
    .filter((edge) => edge.source === source && edge.rel.reason === 'callable-value-flow')
    .map((edge) => edge.rel.targetId)
    .sort();
}
