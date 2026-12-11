import { runPipelineFromRepo } from '../../../dist/core/ingestion/pipeline.js';

/** Pair the graph with the source ranges that contributed to its collapsed edges. */
export async function runPythonPipeline(root, onProgress, options) {
  const freeCallBindings = [];
  const pipeline = await runPipelineFromRepo(root, onProgress, {
    ...options,
    onFreeCallSite(site) {
      freeCallBindings.push(site);
      options?.onFreeCallSite?.(site);
    },
  });
  // Return the pipeline's own object: its deferred phases update it in place.
  pipeline.freeCallBindings = freeCallBindings;
  return pipeline;
}
