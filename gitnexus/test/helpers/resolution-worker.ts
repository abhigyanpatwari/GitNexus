import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { runPipelineFromRepo } from '../../src/core/ingestion/pipeline.js';
import { writeFixtureRepo } from './resolution-graph.js';
import { parseFilesWithWorkers } from './worker-parse.js';

/** Keep the worker and pipeline from the same build in each test runner. */
export function createWorkerFixtures(run: typeof runPipelineFromRepo, workerUrl: URL) {
  async function runFiles(files: Record<string, string>) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-resolve-worker-'));
    try {
      writeFixtureRepo(dir, files);
      const result = await run(dir, () => {}, { workerPoolSize: 1, parseWorkerUrl: workerUrl });
      return result.graph;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  async function labelsFor(filename: string, content: string, name: string) {
    const { graph } = await parseFilesWithWorkers([{ path: filename, content }], { workerUrl });
    return graph.nodes
      .filter((node) => node.properties.name === name)
      .map((node) => node.label)
      .sort();
  }

  async function runFile(filename: string, source: string) {
    const graph = await runFiles({ [filename]: source });
    return graph.relationships.filter((rel) => rel.type === 'CALLS');
  }

  async function callTargetsFor(filename: string, source: string) {
    return (await runFile(filename, source)).map((rel) => rel.targetId).sort();
  }

  async function callEdgeIdsFor(filename: string, source: string) {
    return (await runFile(filename, source)).map((rel) => rel.id).sort();
  }

  function callPairs(graph: Awaited<ReturnType<typeof runFiles>>) {
    return graph.relationships
      .filter((rel) => rel.type === 'CALLS')
      .map((rel) => `${rel.sourceId} -> ${rel.targetId}`)
      .sort();
  }

  async function callEdges(filename: string, source: string) {
    return callPairs(await runFiles({ [filename]: source }));
  }

  async function nodeIdsContaining(filename: string, source: string, needle: string) {
    const graph = await runFiles({ [filename]: source });
    return graph.nodes
      .map((node) => node.id)
      .filter((id) => id.includes(needle))
      .sort();
  }

  async function analyzeMembers(files: Readonly<Record<string, string>>) {
    const graph = await runFiles(files);
    return {
      calls: callPairs(graph),
      ids: graph.nodes.map((node) => node.id).sort(),
    };
  }

  async function analyzeLocalIdentity(filename: string, source: string) {
    const graph = await runFiles({ [filename]: source });
    return {
      calls: callPairs(graph),
      nodes: graph.nodes
        .filter((node) => node.properties.name?.toString().includes('save') === true)
        .map((node) => node.id)
        .sort(),
    };
  }

  return {
    labelsFor,
    callTargetsFor,
    callEdgeIdsFor,
    callEdges,
    nodeIdsContaining,
    analyzeMembers,
    analyzeLocalIdentity,
  };
}
