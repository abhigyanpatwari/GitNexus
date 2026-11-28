/** Each fixed CPU/GPU validation inference has a separate bounded budget. */
export const EMBEDDING_PROBE_TIMEOUT_MS = 30_000;

export async function withEmbeddingProbeTimeout<T>(operation: () => Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('Embedding validation probe timed out')),
          EMBEDDING_PROBE_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
