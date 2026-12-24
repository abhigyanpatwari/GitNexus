/**
 * Child-only local ONNX embedder.
 *
 * Imported solely by `embedding-sidecar.ts`. Parent processes must not import
 * this module — it loads transformers.js / onnxruntime-node after the platform
 * guard, which is what isolation is meant to keep out of analyze/serve/MCP.
 */

if (!process.env.ORT_LOG_LEVEL) {
  process.env.ORT_LOG_LEVEL = '3';
}

import type { FeatureExtractionPipeline, ProgressInfo } from '@huggingface/transformers';
import {
  DEFAULT_EMBEDDING_CONFIG,
  type EmbeddingConfig,
  type ModelProgress,
  type ModelProgressCallback,
} from './types.js';
import type { EmbeddingSidecarDevice } from './embedding-sidecar-protocol.js';
import { resolveEmbeddingConfig } from './config.js';
import { applyHfEnvOverrides, isHfDownloadFailure, withHfDownloadRetry } from './hf-env.js';
import {
  getLocalEmbeddingRuntimeBlocker,
  getMissingLocalEmbeddingStackMessage,
} from './runtime-support.js';
import { ensureOnnxRuntimeCommonResolvable } from './onnxruntime-common-resolver.js';
import { ensureEmbeddingStackResolvable } from './runtime-install.js';
import {
  ensureOnnxRuntimeNodeMatchesSystem,
  isEffectiveCudaAvailable,
} from './onnxruntime-node-resolver.js';
import { logger } from '../logger.js';
import { assertEmbeddingDeviceParity } from './embedding-device-parity.js';
import {
  EmbeddingProbeTimeoutError,
  withEmbeddingProbeTimeout,
} from './embedding-probe-timeout.js';

let embedderInstance: FeatureExtractionPipeline | null = null;
let initPromise: Promise<FeatureExtractionPipeline> | null = null;
let currentDevice: EmbeddingSidecarDevice | null = null;
let activeDimensions = DEFAULT_EMBEDDING_CONFIG.dimensions;
let fatalInitializationError: EmbeddingProbeTimeoutError | undefined;

const DEVICE_PROBE_TEXTS = [
  'function add(a, b) { return a + b; }',
  'Read the configuration file and handle missing network credentials.',
];

const checkGpuParity = async (
  device: 'dml' | 'cuda',
  candidate: FeatureExtractionPipeline,
  createCpu: () => Promise<FeatureExtractionPipeline>,
  warn: (reason: string) => void,
): Promise<{ embedder: FeatureExtractionPipeline; device: 'dml' | 'cuda' | 'cpu' }> => {
  let cpu: FeatureExtractionPipeline | undefined;
  let selected: FeatureExtractionPipeline | undefined;
  let inferenceStillRunning = false;
  try {
    cpu = await createCpu();
    const referenceEmbedder = cpu;
    const options = { pooling: 'mean', normalize: true };
    const reference = await withEmbeddingProbeTimeout(() =>
      referenceEmbedder(DEVICE_PROBE_TEXTS, options),
    );
    try {
      const result = await withEmbeddingProbeTimeout(() => candidate(DEVICE_PROBE_TEXTS, options));
      assertEmbeddingDeviceParity(result, reference, DEVICE_PROBE_TEXTS.length, device);
    } catch (error) {
      if (error instanceof EmbeddingProbeTimeoutError) throw error;
      warn((error instanceof Error ? error.message : String(error)) + '; falling back to CPU');
      selected = cpu;
      return { embedder: cpu, device: 'cpu' };
    }
    selected = candidate;
    return { embedder: candidate, device };
  } catch (error) {
    if (error instanceof EmbeddingProbeTimeoutError) {
      inferenceStillRunning = true;
      fatalInitializationError = error;
      warn('probe timed out; retiring the sidecar instead of reusing an active native session');
      throw error;
    }
    // An unchecked CUDA session cannot be published in the same vector space
    // as CPU. Retire both sessions and let the outer loop try a fresh CPU.
    warn('could not complete the CPU reference probe; falling back to CPU');
    throw error;
  } finally {
    // Do not dispose concurrently with timed-out native inference. The parent
    // retires this process; no session from it can become queryable.
    if (!inferenceStillRunning) await disposeUnusedSessions([candidate, cpu], selected);
  }
};

/** Dispose every validation session except the one selected for use. */
const disposeUnusedSessions = async (
  sessions: readonly (FeatureExtractionPipeline | undefined)[],
  selected: FeatureExtractionPipeline | undefined,
): Promise<void> => {
  await Promise.all(
    sessions
      .filter((session) => session !== undefined && session !== selected)
      .map(async (session) => {
        try {
          await session?.dispose?.();
        } catch (error) {
          logger.warn({ err: error }, 'Failed to dispose an embedding validation session');
        }
      }),
  );
};

const formatDeviceLabel = (device: EmbeddingSidecarDevice): string => {
  switch (device) {
    case 'dml':
      return 'GPU (DirectML/DirectX12)';
    case 'cuda':
      return 'GPU (CUDA)';
    default:
      return device.toUpperCase();
  }
};

export const getCurrentDevice = (): EmbeddingSidecarDevice | null => currentDevice;

export const initLocalEmbedder = async (
  onProgress?: ModelProgressCallback,
  config: Partial<EmbeddingConfig> = {},
  forceDevice?: EmbeddingSidecarDevice,
  onWarning?: (message: string) => void,
): Promise<FeatureExtractionPipeline> => {
  if (fatalInitializationError) throw fatalInitializationError;
  const runtimeBlocker = getLocalEmbeddingRuntimeBlocker();
  if (runtimeBlocker) {
    throw new Error(runtimeBlocker);
  }

  if (embedderInstance) {
    return embedderInstance;
  }

  if (initPromise) {
    return initPromise;
  }

  const finalConfig = resolveEmbeddingConfig(config);
  const gpuDevice: EmbeddingSidecarDevice = isEffectiveCudaAvailable()
    ? 'cuda'
    : process.platform === 'win32'
      ? 'dml'
      : 'cpu';
  const requestedDevice =
    forceDevice || (finalConfig.device === 'auto' ? gpuDevice : finalConfig.device);

  initPromise = (async () => {
    try {
      ensureEmbeddingStackResolvable();
      ensureOnnxRuntimeCommonResolvable();
      ensureOnnxRuntimeNodeMatchesSystem();
      const { pipeline, env } = await import('@huggingface/transformers').catch((err: unknown) => {
        const missing = getMissingLocalEmbeddingStackMessage(err);
        if (missing) throw new Error(missing);
        throw err;
      });

      env.allowLocalModels = false;
      applyHfEnvOverrides(env);

      const isDev = process.env.NODE_ENV === 'development';
      if (isDev) {
        logger.info(`🧠 Loading embedding model: ${finalConfig.modelId}`);
      }

      const progressCallback = onProgress
        ? (data: ProgressInfo) => {
            const progress: ModelProgress = {
              status:
                data.status === 'progress_total'
                  ? 'progress'
                  : ((data.status as ModelProgress['status']) ?? 'progress'),
              file: 'file' in data ? data.file : undefined,
              progress: 'progress' in data ? data.progress : undefined,
              loaded: 'loaded' in data ? data.loaded : undefined,
              total: 'total' in data ? data.total : undefined,
            };
            onProgress(progress);
          }
        : undefined;

      const devicesToTry: EmbeddingSidecarDevice[] =
        requestedDevice === 'dml' || requestedDevice === 'cuda'
          ? [requestedDevice, 'cpu']
          : [requestedDevice];

      for (const device of devicesToTry) {
        try {
          if (isDev && device === 'dml') {
            logger.info('🔧 Trying DirectML (DirectX12) GPU backend...');
          } else if (isDev && device === 'cuda') {
            logger.info('🔧 Trying CUDA GPU backend...');
          } else if (isDev && device === 'cpu') {
            logger.info('🔧 Using CPU backend...');
          } else if (isDev && device === 'wasm') {
            logger.info('🔧 Using WASM backend (slower)...');
          }

          const createEmbedder = (target: EmbeddingSidecarDevice) =>
            withHfDownloadRetry(
              () =>
                pipeline('feature-extraction', finalConfig.modelId, {
                  device: target,
                  dtype: 'fp32',
                  progress_callback: progressCallback,
                  session_options: {
                    logSeverityLevel: 3,
                    intraOpNumThreads: finalConfig.threads,
                    interOpNumThreads: 1,
                    executionMode: 'sequential',
                  },
                }),
              {
                onRetry: isDev
                  ? (attempt, max, err) =>
                      logger.warn(
                        { attempt, max, err: err.message },
                        `⚠️  Model download network error (attempt ${attempt}/${max}), retrying…`,
                      )
                  : undefined,
              },
            );
          const candidate = await createEmbedder(device);
          const selected =
            device === 'dml' || device === 'cuda'
              ? await checkGpuParity(
                  device,
                  candidate,
                  () => createEmbedder('cpu'),
                  (reason) => {
                    const label = device === 'dml' ? 'DirectML' : 'CUDA';
                    const message = `${label} embedding validation failed: ${reason}.`;
                    logger.warn(message);
                    onWarning?.(message);
                  },
                )
              : { embedder: candidate, device };
          embedderInstance = selected.embedder;
          currentDevice = selected.device;
          activeDimensions = finalConfig.dimensions;

          if (isDev) {
            logger.info(`✅ Using ${formatDeviceLabel(selected.device)} backend`);
            logger.info('✅ Embedding model loaded successfully');
          }

          return selected.embedder;
        } catch (deviceError) {
          if (deviceError instanceof EmbeddingProbeTimeoutError) throw deviceError;
          const errMsg = deviceError instanceof Error ? deviceError.message : String(deviceError);
          if (isHfDownloadFailure(errMsg)) {
            const endpointHint = process.env.HF_ENDPOINT
              ? `The configured endpoint (${process.env.HF_ENDPOINT}) may be unreachable.`
              : `huggingface.co may be unreachable from your network.\n` +
                `  Set HF_ENDPOINT to a mirror and retry:\n` +
                `    HF_ENDPOINT=https://hf-mirror.com npx gitnexus analyze --embeddings\n` +
                `    (Windows: set HF_ENDPOINT=https://hf-mirror.com && npx gitnexus analyze --embeddings)`;
            throw new Error(`Failed to download embedding model: ${errMsg}\n  ${endpointHint}`);
          }
          if (isDev && (device === 'cuda' || device === 'dml')) {
            const gpuType = device === 'dml' ? 'DirectML' : 'CUDA';
            logger.info(`⚠️  ${gpuType} not available, falling back to CPU...`);
          }
          if (device === devicesToTry[devicesToTry.length - 1]) {
            throw deviceError;
          }
        }
      }

      throw new Error('No suitable device found for embedding model');
    } catch (error) {
      initPromise = null;
      embedderInstance = null;
      throw error;
    }
  })();

  return initPromise;
};

const getLocalEmbedder = (): FeatureExtractionPipeline => {
  if (!embedderInstance) {
    throw new Error('Embedder not initialized. Call initLocalEmbedder() first.');
  }
  return embedderInstance;
};

export const localEmbedBatch = async (texts: string[]): Promise<Float32Array[]> => {
  if (texts.length === 0) {
    return [];
  }

  const embedder = getLocalEmbedder();
  const result = await embedder(texts, {
    pooling: 'mean',
    normalize: true,
  });

  const data = result.data as ArrayLike<number>;
  const dims = (result as { dims?: number[] }).dims;
  const dimensions =
    typeof dims?.[dims.length - 1] === 'number' ? dims[dims.length - 1] : activeDimensions;
  const embeddings: Float32Array[] = [];

  for (let i = 0; i < texts.length; i++) {
    const start = i * dimensions;
    const end = start + dimensions;
    embeddings.push(new Float32Array(Array.prototype.slice.call(data, start, end)));
  }

  return embeddings;
};
