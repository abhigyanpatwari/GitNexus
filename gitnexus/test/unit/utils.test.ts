import { describe, it, expect, vi } from 'vitest';
import { generateId, inSeries, mapConcurrent } from '../../src/lib/utils.js';

describe('generateId', () => {
  it('creates id from label and name', () => {
    expect(generateId('Function', 'main')).toBe('Function:main');
  });

  it('handles labels with various node types', () => {
    expect(generateId('File', 'src/index.ts')).toBe('File:src/index.ts');
    expect(generateId('Class', 'UserService')).toBe('Class:UserService');
    expect(generateId('Method', 'getData')).toBe('Method:getData');
    expect(generateId('Folder', 'src')).toBe('Folder:src');
    expect(generateId('Interface', 'IUser')).toBe('Interface:IUser');
  });

  it('handles special characters in name', () => {
    expect(generateId('Function', 'path/to/file.ts:init')).toBe('Function:path/to/file.ts:init');
  });

  it('handles empty strings', () => {
    expect(generateId('', '')).toBe(':');
    expect(generateId('', 'name')).toBe(':name');
    expect(generateId('label', '')).toBe('label:');
  });

  it('handles relationship IDs', () => {
    expect(generateId('CONTAINS', 'Folder:src->File:src/index.ts')).toBe(
      'CONTAINS:Folder:src->File:src/index.ts',
    );
  });

  it('handles multi-language node types', () => {
    expect(generateId('Struct', 'Point')).toBe('Struct:Point');
    expect(generateId('Trait', 'Display')).toBe('Trait:Display');
    expect(generateId('Impl', 'Display for Point')).toBe('Impl:Display for Point');
    expect(generateId('Enum', 'Color')).toBe('Enum:Color');
    expect(generateId('Namespace', 'std')).toBe('Namespace:std');
    expect(generateId('Constructor', 'User')).toBe('Constructor:User');
  });
});

describe('mapConcurrent', () => {
  /**
   * Yield to the event loop once the microtask queue is drained, which is
   * exactly when `mapConcurrent` has finished awaiting one wave and started the
   * next. `setImmediate` fires after microtasks by definition, so this waits on
   * the scheduler rather than on elapsed time.
   */
  const settleWave = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

  /**
   * Drive `mapConcurrent` over `itemCount` items whose promises are all held
   * open by hand, releasing everything in flight one batch at a time.
   *
   * Same idea as the ordering test above: real `setTimeout` sleeps only made
   * the same contract slower and jitter-dependent — a loaded shard could let a
   * 5ms item outlive the next scheduling decision. Here nothing settles until
   * this function says so, so `peak` is the scheduler's doing and nothing else.
   *
   * Returns how many items were in flight at the start of each batch, and the
   * highest number ever concurrently in flight.
   */
  async function releaseInWaves(
    itemCount: number,
    concurrency: number,
  ): Promise<{ started: number[]; peak: number }> {
    let inFlight = 0;
    let peak = 0;
    const holds: (() => void)[] = [];
    const settled = mapConcurrent(
      Array.from({ length: itemCount }, (_, i) => i),
      () =>
        new Promise<void>((resolve) => {
          inFlight += 1;
          peak = Math.max(peak, inFlight);
          holds.push(() => {
            inFlight -= 1;
            resolve();
          });
        }),
      { concurrency },
    );

    const started: number[] = [];
    for (let wave = 0; wave < Math.ceil(itemCount / concurrency); wave += 1) {
      started.push(holds.length);
      for (const release of holds.splice(0)) release();
      await settleWave();
    }

    await settled;
    return { started, peak };
  }

  it('returns results in INPUT order regardless of completion order', async () => {
    // Deterministic by construction: each item's promise is settled by hand in
    // an order chosen here, so the test cannot depend on how loaded the shard
    // is. Real `setTimeout` deltas would only make the same contract flaky.
    const completed: string[] = [];
    const resolvers: (() => void)[] = [];
    const settled = mapConcurrent(
      ['a', 'b', 'c'],
      (item) =>
        new Promise<string>((resolve) => {
          resolvers.push(() => {
            completed.push(item);
            resolve(item.toUpperCase());
          });
        }),
      { concurrency: 3 },
    );

    // All three `run` calls happen before any of them can settle — otherwise the
    // completion order below would not be ours to choose.
    expect(resolvers).toHaveLength(3);
    for (const index of [2, 0, 1]) resolvers[index]();

    expect(await settled).toEqual(['A', 'B', 'C']);
    expect(completed).toEqual(['c', 'a', 'b']);
  });

  it('never exceeds the concurrency limit', async () => {
    const { started, peak } = await releaseInWaves(9, 2);

    // 9 items at concurrency 2: four full waves and a remainder of one. Nothing
    // ran outside a wave, which is what the peak below rests on — an
    // implementation that ignored `concurrency` would show 9 here and a peak
    // of 9.
    expect(started).toEqual([2, 2, 2, 2, 1]);
    expect(peak).toBe(2);
  });

  it('degrades a failed batch to undefined and keeps the rest', async () => {
    const onError = vi.fn();
    const behavior: Record<string, () => Promise<string>> = {
      'ok-1': async () => 'ok-1',
      boom: async () => {
        throw new Error('query failed');
      },
      'ok-2': async () => 'ok-2',
    };
    const results = await mapConcurrent(['ok-1', 'boom', 'ok-2'], (item) => behavior[item](), {
      concurrency: 3,
      onError,
    });

    expect(results).toEqual(['ok-1', undefined, 'ok-2']);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('runs sequentially when concurrency is 1', async () => {
    const { started, peak } = await releaseInWaves(3, 1);

    expect(started).toEqual([1, 1, 1]);
    expect(peak).toBe(1);
  });

  it('rejects a non-finite concurrency instead of silently returning no results', async () => {
    // `Math.max(1, NaN)` is `NaN`, and an unguarded `chunk` turned that into a
    // single EMPTY wave: no item ever ran, no error was raised, and the caller
    // read the empty result as "nothing matched" (#2915).
    const run = vi.fn(async (item: number) => item);

    await expect(mapConcurrent([1, 2, 3], run, { concurrency: Number.NaN })).rejects.toThrow(
      RangeError,
    );
    expect(run).not.toHaveBeenCalled();
  });
});

describe('inSeries', () => {
  it('runs each step after the previous one settles, in order', async () => {
    const events: string[] = [];
    let active = 0;
    let peak = 0;
    await inSeries([30, 0, 10], async (delay) => {
      active++;
      peak = Math.max(peak, active);
      events.push(`start ${delay}`);
      await new Promise((resolve) => setTimeout(resolve, delay));
      events.push(`end ${delay}`);
      active--;
    });
    expect(peak).toBe(1);
    expect(events).toEqual(['start 30', 'end 30', 'start 0', 'end 0', 'start 10', 'end 10']);
  });

  it('stops at the first failure without starting later steps', async () => {
    const seen: number[] = [];
    await expect(
      inSeries([1, 2, 3], async (n) => {
        seen.push(n);
        if (n === 2) throw new Error('step 2 failed');
      }),
    ).rejects.toThrow('step 2 failed');
    expect(seen).toEqual([1, 2]);
  });

  it('pulls the next item only after the previous step settles', async () => {
    const events: string[] = [];
    function* items() {
      for (let i = 0; i < 3; i++) {
        events.push(`pull ${i}`);
        yield i;
      }
    }
    await inSeries(items(), async (i) => {
      await Promise.resolve();
      events.push(`done ${i}`);
    });
    expect(events).toEqual(['pull 0', 'done 0', 'pull 1', 'done 1', 'pull 2', 'done 2']);
  });

  it('rejects when the iterable throws, after the earlier steps ran', async () => {
    const seen: number[] = [];
    function* items() {
      yield 1;
      throw new Error('source failed');
    }
    await expect(
      inSeries(items(), async (n) => {
        seen.push(n);
      }),
    ).rejects.toThrow('source failed');
    expect(seen).toEqual([1]);
  });

  it('closes the iterator when a step fails', async () => {
    let closed = false;
    function* items() {
      try {
        yield 1;
        yield 2;
      } finally {
        closed = true;
      }
    }
    await expect(
      inSeries(items(), async () => {
        throw new Error('step failed');
      }),
    ).rejects.toThrow('step failed');
    expect(closed).toBe(true);
  });

  it('reports the step error when closing the iterator also throws', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      function* items() {
        try {
          yield 1;
        } finally {
          throw new Error('cleanup failed');
        }
      }
      await expect(
        inSeries(items(), async () => {
          throw new Error('step failed');
        }),
      ).rejects.toThrow('step failed');
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('rejects when reading an iterator result throws on a later step', async () => {
    const seen: number[] = [];
    let calls = 0;
    const items: Iterable<number> = {
      [Symbol.iterator]: () => ({
        next: () => {
          calls++;
          if (calls === 1) return { done: false, value: 1 };
          return {
            get done(): boolean {
              throw new Error('result failed');
            },
            value: undefined,
          } as unknown as IteratorResult<number>;
        },
      }),
    };
    await expect(
      inSeries(items, async (n) => {
        seen.push(n);
      }),
    ).rejects.toThrow('result failed');
    expect(seen).toEqual([1]);
  });

  it('rejects when a step throws before returning a promise', async () => {
    const step = (() => {
      throw new Error('sync failure');
    }) as unknown as (n: number) => Promise<void>;
    await expect(inSeries([1], step)).rejects.toThrow('sync failure');
  });

  it('completes a long lazy iterable', async () => {
    let total = 0;
    function* items() {
      for (let i = 0; i < 100_000; i++) yield i;
    }
    await inSeries(items(), async (n) => {
      total += n;
    });
    expect(total).toBe(4_999_950_000);
  });

  it('resolves immediately for no items', async () => {
    await expect(inSeries([], async () => {})).resolves.toBeUndefined();
  });
});
