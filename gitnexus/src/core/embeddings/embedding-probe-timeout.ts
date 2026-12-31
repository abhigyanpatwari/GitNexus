/** Each fixed CPU/GPU validation inference has a separate bounded budget. */
export const EMBEDDING_PROBE_TIMEOUT_MS = 30_000;

/** A timeout cannot cancel ONNX inference; the containing process must be retired. */
export class EmbeddingProbeTimeoutError extends Error {
  constructor() {
    super('Embedding validation probe timed out; restart the sidecar with CPU selected.');
    this.name = 'EmbeddingProbeTimeoutError';
  }
}

export async function withEmbeddingProbeTimeout<T>(operation: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new EmbeddingProbeTimeoutError()),
          EMBEDDING_PROBE_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
