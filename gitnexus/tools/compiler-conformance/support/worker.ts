import { parseFilesWithWorkers as parse } from '../../../test/helpers/worker-parse.js';
import { createWorkerFixtures } from '../../../test/helpers/resolution-worker.js';
import { bundledParseWorker } from '../bundled-worker.mjs';
import { runPipelineFromRepo } from './fixtures.js';

export const parseFilesWithWorkers: typeof parse = (files, options) =>
  parse(files, { ...options, workerUrl: bundledParseWorker });

export const {
  labelsFor,
  callTargetsFor,
  callEdgeIdsFor,
  callEdges,
  nodeIdsContaining,
  analyzeMembers,
  analyzeLocalIdentity,
} = createWorkerFixtures(runPipelineFromRepo, bundledParseWorker);
