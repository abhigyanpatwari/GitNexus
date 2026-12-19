import type { readFileSync as ReadFileSync } from 'node:fs';
import type { MockedFunction } from 'vitest';

/**
 * Report `startTime` as every process's start time and `state` as its state,
 * the way /proc/<pid>/stat does on Linux, or make it unreadable (`null`). `mocked` is the test's mock of
 * node:fs `readFileSync`, and `actual` the real one. Returns a function that
 * restores the platform; the caller resets the mock.
 */
export function stubProcStartTime(
  mocked: MockedFunction<typeof ReadFileSync>,
  actual: typeof ReadFileSync,
  startTime: string | null,
  state = 'S',
): () => void {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform') ?? {
    value: process.platform,
    configurable: true,
  };
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  mocked.mockImplementation(((file: Parameters<typeof ReadFileSync>[0], ...rest: unknown[]) => {
    if (!/^\/proc\/\d+\/stat$/.test(String(file))) {
      return (actual as (...args: unknown[]) => unknown)(file, ...rest);
    }
    if (startTime === null) {
      throw Object.assign(new Error(`ENOENT: injected, open '${String(file)}'`), {
        code: 'ENOENT',
      });
    }
    // Field 22 (starttime) follows the state and 18 other fields after `(comm)`.
    return `1 (node) ${[state, ...new Array<string>(18).fill('0'), startTime].join(' ')}`;
  }) as typeof ReadFileSync);
  return () => Object.defineProperty(process, 'platform', platform);
}
