// Exercise process death at the sealed/private -> online/publication boundary.
import path from 'node:path';
import { acquireAnalysisSlotLock } from '../../dist/storage/analysis-slot-lock.js';
import { loadMeta } from '../../dist/storage/repo-manager.js';
import { resolveHostAnalysisResources } from '../../dist/core/analysis-host-resources.js';
import { runAnalysisEmbeddingPhase } from '../../dist/core/analysis-embedding-phase.js';
import { syncDeferredVectors } from '../../dist/core/embeddings/deferred-vector-publication.js';

const slot = process.argv[2];
const lock = await acquireAnalysisSlotLock(slot, { sweep: false });
try {
  const meta = await loadMeta(slot);
  const resources = resolveHostAnalysisResources({
    mainHeapMb: 512,
    includeParsing: false,
    includeEmbeddings: true,
  });
  await syncDeferredVectors(
    slot,
    meta,
    path.join(slot, meta.graphPath),
    lock,
    async (metadataDirectory, graphPath, beforeProviderBatch) => {
      const completed = await runAnalysisEmbeddingPhase({
        metadataDirectory,
        graphPath,
        beforeProviderBatch,
        resources,
        nodeLimit: 0,
        callbacks: { onProgress() {} },
      });
      if (process.send) {
        process.send('sealed');
        await new Promise((resolve) => process.once('message', resolve));
      }
      return completed;
    },
  );
} finally {
  lock.release();
}
