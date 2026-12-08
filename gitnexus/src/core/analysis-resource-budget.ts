/** Pure admission policy. Reservations are not an OS-enforced RSS limit. */
const MIB = 1024 * 1024;
export const MIN_GRAPH_POOL_BYTES = 8 * MIB;
const GRAPH_POOL_MB = 256;
const VECTOR_POOL_MB = 64;
const MIN_MAIN_HEAP_MB = 384;
const MIN_WORKER_HEAP_MB = 512;
const WORKER_NATIVE_MB = 128;

export interface AnalysisResourceRequest {
  /** Effective process/container RAM, before reserving host headroom. */
  effectiveMemoryBytes: number;
  availableCpus: number;
  /** Explicit total reservation ceiling; independent of the heap-only flag. */
  totalMb?: number;
  mainHeapMb?: number;
  /** The runtime's own heap limit when nothing pinned one: the automatic main
   * heap never exceeds it, and may be admitted below it. */
  mainHeapLimitMb?: number;
  workers?: number;
  workerHeapMb?: number;
  embeddingThreads?: number;
  /** Existing automatic worker policy; explicit workers still wins. */
  preferredWorkers?: number;
  /** Resume/sync can admit embeddings without reserving parser workers. */
  includeParsing?: boolean;
  /** False when this invocation will not embed anything: the vector pool,
   * model and embedding queues are not charged, and the embedding phase
   * reports no reservation. Defaults to true. */
  includeEmbeddings?: boolean;
  /** False when the parser pool cannot enforce a worker's own heap cap (V8's
   * flags are frozen, or the heap flags read do not explain the main heap);
   * every worker then inherits the main heap and is charged for it. Defaults
   * to true. */
  workerHeapCapEnforced?: boolean;
  graphPoolBytes?: number;
  /** LadybugDB COPY accounting uses OS-page-sized granules. */
  graphPoolGranuleRatio?: number;
  /** Resident parent process, charged once per child phase. */
  supervisorBytes?: number;
  /** Estimated peak model/sidecar allocation; zero for an HTTP provider. */
  modelMemoryMb: number;
}

export interface AnalysisResourceBudget {
  readonly totalBytes: number;
  readonly automatic: boolean;
  readonly headroomBytes: number;
  readonly supervisorBytes: number;
  readonly mainHeapMb: number;
  readonly parse: {
    readonly workers: number;
    /** Parser workers the operator asked for: the explicit count, or 1 when
     * automatic sizing chooses it; 0 without parsing. */
    readonly requestedWorkers: number;
    readonly workerHeapMb: number;
    readonly workerNativeBytes: number;
    readonly graphPoolBytes: number;
    /** Graph writes run after parser workers drain and may use the full CPU allowance. */
    readonly nativeThreads: number;
    readonly reservedBytes: number;
  };
  readonly embedding: {
    readonly graphPoolBytes: number;
    readonly vectorPoolBytes: number;
    readonly modelBytes: number;
    /** Sidecar old-generation allocation, included in modelBytes with native/young space. */
    readonly modelHeapMb: number;
    /** Combined source, expanded text, encoded request, vectors and prefetch. */
    readonly queueBytes: number;
    readonly nativeThreads: number;
    /** Vector index construction follows all model/provider work, so it may
     * use the whole CPU allowance rather than the model's thread cap. */
    readonly indexThreads: number;
    readonly reservedBytes: number;
  };
}

/**
 * The 6 GiB PDG guard, measured on the release corpus with one requested
 * parser worker. It has two effects: one native database thread for COPY and
 * full-text indexing (`run-analyze.ts`), and on Linux with glibc two allocator
 * arenas for the first analyze child (`cli/analyze.ts`), which also runs the
 * parser pool. It follows the worker count the operator requested, so when
 * admission fits several automatic workers beside a small explicit main heap,
 * they parse under two arenas too: slower than allocator defaults, at a lower
 * peak RSS (docs/optimize/pdg-spill-time-memory-report.md).
 */
export function isConstrainedPdgBuild(
  pdg: boolean | undefined,
  budget: AnalysisResourceBudget,
): boolean {
  return (
    pdg === true &&
    !budget.automatic &&
    budget.totalBytes <= 6144 * MIB &&
    budget.parse.requestedWorkers === 1
  );
}

function reservedMainHeapMb(
  request: AnalysisResourceRequest,
  maximumMainMb: number,
  totalMb: number,
  inheritsMainHeap: boolean,
): number {
  if (request.mainHeapMb !== undefined) return integer(request.mainHeapMb, 'main heap reservation');
  const inheritedLimit = inheritsMainHeap
    ? Math.max(MIN_MAIN_HEAP_MB, Math.floor(totalMb * 0.35))
    : Infinity;
  const runtimeLimit =
    request.mainHeapLimitMb === undefined
      ? Infinity
      : Math.max(MIN_MAIN_HEAP_MB, integer(request.mainHeapLimitMb, 'main heap limit'));
  return Math.min(16_384, maximumMainMb, inheritedLimit, runtimeLimit);
}

function integer(value: number, label: string, minimum = 1): number {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${label} must be a safe integer of at least ${minimum}`);
  }
  return value;
}

function bytes(mb: number, label: string): number {
  return integer(integer(mb, label, 0) * MIB, `${label} in bytes`, 0);
}

export const UNBOUNDED_GRAPH_POOL_MESSAGE =
  "Zero graph pool bytes selects LadybugDB's native 80%-of-RAM default, which bounded analysis cannot reserve. " +
  `Unset GITNEXUS_LBUG_BUFFER_POOL_SIZE for automatic sizing or set a positive byte limit of at least ${MIN_GRAPH_POOL_BYTES}.`;

/** Resolve before opening a writable database or starting parser/model work. */
export function resolveAnalysisResourceBudget(
  request: AnalysisResourceRequest,
): AnalysisResourceBudget {
  if (request.graphPoolBytes === 0) throw new Error(UNBOUNDED_GRAPH_POOL_MESSAGE);
  const memory = integer(request.effectiveMemoryBytes, 'effectiveMemoryBytes');
  const cpus = integer(request.availableCpus, 'availableCpus');
  const embeddingThreads =
    request.embeddingThreads === undefined
      ? Math.min(4, cpus)
      : integer(request.embeddingThreads, 'embedding threads');
  if (embeddingThreads > cpus) throw new Error('Embedding threads exceed the CPU allowance');
  const availableMb = Math.floor(memory / MIB);
  const automatic = request.totalMb === undefined;
  const totalMb =
    request.totalMb === undefined
      ? Math.floor(availableMb * 0.75)
      : integer(request.totalMb, 'resource budget');
  if (totalMb > availableMb) {
    throw new Error(
      `Resource budget ${totalMb} MiB exceeds effective process memory ${availableMb} MiB`,
    );
  }
  const headroomMb = Math.max(128, Math.ceil(totalMb * 0.12));
  const supervisorMb = Math.ceil(
    integer(request.supervisorBytes ?? 0, 'supervisor reservation', 0) / MIB,
  );
  const poolScale = integer(request.graphPoolGranuleRatio ?? 1, 'graph pool granule ratio');
  const graphPoolBytes =
    request.graphPoolBytes === undefined
      ? bytes(
          Math.max(GRAPH_POOL_MB * poolScale, Math.min(4096, Math.floor(totalMb * 0.15))),
          'graph pool',
        )
      : integer(request.graphPoolBytes, 'graph pool bytes', MIN_GRAPH_POOL_BYTES);
  // Zero is the native engine's unbounded override, never a bounded allocation.
  const graphPoolMb = Math.ceil(graphPoolBytes / MIB);
  // A run without embeddings never opens the vector pool, loads a model or
  // queues embedding input, so charging those reservations would reject an
  // explicit budget that fits the phases this invocation actually runs.
  const includeEmbeddings = request.includeEmbeddings !== false;
  // Automatic sizing must stay unchanged: the 4096 MiB ceiling keeps the
  // default pool fixed on large hosts and preserves the existing admission
  // decision. Only an explicit --resource-budget lets the HNSW buffer pool
  // grow past that ceiling, since that is the regime where larger repos need
  // more embedding capacity.
  const scaledVectorPoolMb = Math.floor(totalMb / 8);
  const sizedVectorPoolMb = automatic ? Math.min(4096, scaledVectorPoolMb) : scaledVectorPoolMb;
  const vectorPoolMb = includeEmbeddings ? Math.max(VECTOR_POOL_MB, sizedVectorPoolMb) : 0;
  const modelMb = includeEmbeddings ? integer(request.modelMemoryMb, 'model reservation', 0) : 0;
  if (modelMb > 0 && modelMb < 512)
    throw new Error(
      'Local model reservation must be at least 512 MiB for heap and native allocations',
    );
  // A supported 10 MiB source node needs its full text/AST working set. Larger
  // explicit budgets must be able to admit it without truncating its content.
  const queueMb = includeEmbeddings ? Math.max(16, Math.min(512, Math.floor(totalMb / 32))) : 0;
  const embeddingFixedMb =
    headroomMb + supervisorMb + graphPoolMb + vectorPoolMb + modelMb + queueMb;
  const includeParsing = request.includeParsing !== false;
  const cpuWorkers = Math.max(1, cpus - 1);
  const desiredWorkers =
    request.workers === undefined
      ? Math.min(integer(request.preferredWorkers ?? 4, 'preferred workers'), cpuWorkers)
      : integer(request.workers, 'parser workers');
  const explicitWorkerHeapMb =
    request.workerHeapMb === undefined
      ? undefined
      : integer(request.workerHeapMb, 'worker heap reservation');
  // The worker count the operator asked for (1 when automatic): every admission
  // must fit these, and the budget reports them as parse.requestedWorkers.
  const requiredWorkers = includeParsing ? (request.workers ?? 1) : 0;
  // The parser pool enforces this cap on every worker it spawns, so a worker is
  // charged its own heap and native allowance, never the main heap.
  const workerReserveMb = (explicitWorkerHeapMb ?? MIN_WORKER_HEAP_MB) + WORKER_NATIVE_MB;
  // When it cannot, every worker inherits the main heap. Charge each one that
  // heap and leave room for it, as before workers had enforced caps.
  const inheritsMainHeap = request.workerHeapCapEnforced === false;
  const parseBaseMb = headroomMb + supervisorMb + graphPoolMb;
  const parseFixedMb = parseBaseMb + requiredWorkers * workerReserveMb;
  // The main heap holds the analysis peak, so it is sized first: it takes what
  // the pools, headroom and required workers leave. Workers only add speed.
  const maximumMainMb = inheritsMainHeap
    ? Math.min(
        totalMb - Math.max(embeddingFixedMb, parseFixedMb),
        Math.floor(
          (totalMb - parseBaseMb - requiredWorkers * WORKER_NATIVE_MB) / (requiredWorkers + 1),
        ),
      )
    : totalMb - Math.max(embeddingFixedMb, parseFixedMb);
  const mainHeapMb = reservedMainHeapMb(request, maximumMainMb, totalMb, inheritsMainHeap);
  const totalBytes = bytes(totalMb, 'resource budget');
  // --memory-budget has an established 200 MiB minimum. Preserve that explicit
  // choice; the larger floor is only the automatic sizing policy.
  const minimumMainMb = request.mainHeapMb === undefined ? MIN_MAIN_HEAP_MB : 200;
  if (mainHeapMb < minimumMainMb || mainHeapMb > maximumMainMb) {
    const requiredMainMb = Math.max(minimumMainMb, request.mainHeapMb ?? 0);
    const requiredWorkerMb = inheritsMainHeap
      ? Math.max(requiredMainMb, explicitWorkerHeapMb ?? MIN_WORKER_HEAP_MB) + WORKER_NATIVE_MB
      : workerReserveMb;
    const minimum =
      requiredMainMb + Math.max(embeddingFixedMb, parseBaseMb + requiredWorkers * requiredWorkerMb);
    throw new Error(
      `Resource budget ${totalMb} MiB cannot admit parser/model work; requires at least ${minimum} MiB for these allocations. ` +
        'Reduce explicit reservations or concurrent analyses, or increase available RAM. ' +
        'If using a local embedding model, an HTTP embedding provider can reduce its reservation.',
    );
  }

  // Explicit worker counts intentionally permit CPU oversubscription, as the
  // parser's existing override does. Reserve every worker's heap/native memory
  // below; automatic concurrency fills what the main heap leaves, bounded by
  // the usable CPU count.
  const workerBudgetMb = totalMb - parseBaseMb - mainHeapMb;
  if (
    includeParsing &&
    explicitWorkerHeapMb !== undefined &&
    explicitWorkerHeapMb < MIN_WORKER_HEAP_MB
  ) {
    throw new Error(`Worker heap reservation must be at least ${MIN_WORKER_HEAP_MB} MiB`);
  }
  const chargedWorkerMb = inheritsMainHeap
    ? Math.max(mainHeapMb, explicitWorkerHeapMb ?? MIN_WORKER_HEAP_MB) + WORKER_NATIVE_MB
    : workerReserveMb;
  let workers = 0;
  if (includeParsing) {
    workers =
      request.workers === undefined
        ? Math.min(desiredWorkers, Math.floor(workerBudgetMb / chargedWorkerMb))
        : desiredWorkers;
  }
  const ownWorkerHeapMb =
    explicitWorkerHeapMb ??
    Math.min(4096, Math.floor(workerBudgetMb / Math.max(1, workers)) - WORKER_NATIVE_MB);
  const effectiveWorkerHeapMb = inheritsMainHeap
    ? Math.max(mainHeapMb, ownWorkerHeapMb)
    : ownWorkerHeapMb;
  const workerHeapMb = includeParsing ? effectiveWorkerHeapMb : 0;
  const parseReservedMb =
    headroomMb +
    supervisorMb +
    graphPoolMb +
    mainHeapMb +
    workers * (workerHeapMb + WORKER_NATIVE_MB);
  if (
    (includeParsing && (workers < 1 || workerHeapMb < MIN_WORKER_HEAP_MB)) ||
    parseReservedMb > totalMb
  ) {
    throw new Error(
      `Parser workers do not fit resource budget ${totalMb} MiB; reduce workers or explicit heap reservations`,
    );
  }
  // The embedding phase shares the main heap but only runs when this
  // invocation may embed; otherwise it reserves nothing.
  const embeddingReservedMb = includeEmbeddings ? mainHeapMb + embeddingFixedMb : 0;
  return Object.freeze({
    totalBytes,
    automatic,
    headroomBytes: bytes(headroomMb, 'headroom'),
    supervisorBytes: bytes(supervisorMb, 'supervisor reservation'),
    mainHeapMb,
    parse: Object.freeze({
      workers,
      requestedWorkers: requiredWorkers,
      workerHeapMb,
      workerNativeBytes: bytes(WORKER_NATIVE_MB, 'worker native reservation'),
      graphPoolBytes,
      nativeThreads: cpus,
      reservedBytes: bytes(parseReservedMb, 'parse reservation'),
    }),
    embedding: Object.freeze({
      graphPoolBytes,
      vectorPoolBytes: bytes(vectorPoolMb, 'vector pool'),
      modelBytes: bytes(modelMb, 'model reservation'),
      modelHeapMb: modelMb === 0 ? 0 : Math.min(1024, Math.floor(modelMb / 4)),
      queueBytes: bytes(queueMb, 'embedding queues'),
      nativeThreads: embeddingThreads,
      indexThreads: cpus,
      reservedBytes: bytes(embeddingReservedMb, 'embedding reservation'),
    }),
  });
}

/** Account retained payloads before admission, including a prefetched unit. */
export class EmbeddingByteBudget {
  private retained = 0;
  private peak = 0;

  constructor(readonly limit: number) {
    integer(limit, 'embedding byte budget');
  }

  get usedBytes(): number {
    return this.retained;
  }
  get peakBytes(): number {
    return this.peak;
  }

  reserve(size: number): () => void {
    integer(size, 'retained payload bytes', 0);
    if (size > this.limit - this.retained) {
      throw new Error(
        `Embedding payload requires ${size} bytes with ${this.limit - this.retained} bytes available`,
      );
    }
    this.retained += size;
    this.peak = Math.max(this.peak, this.retained);
    let released = false;
    return () => {
      if (released) throw new Error('Embedding byte reservation released twice');
      released = true;
      this.retained -= size;
    };
  }
}
