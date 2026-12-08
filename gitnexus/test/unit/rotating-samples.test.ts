import { expect, it, vi } from 'vitest';
import { rotatingSamples } from '../../bench/lib/identity-guard.mjs';

it('starts one benchmark measurement per pull and stops on its first rejection', async () => {
  const measure = vi.fn((fixture: string, index: number, round: number) => {
    if (round === 1 && index === 1) return Promise.reject(new Error('measurement failed'));
    return Promise.resolve(fixture);
  });
  const samples = rotatingSamples(['a', 'b'], 2, measure)[Symbol.asyncIterator]();
  expect(measure).not.toHaveBeenCalled();
  await expect(samples.next()).resolves.toEqual({ done: false, value: 'a' });
  expect(measure.mock.calls).toEqual([['a', 0, 0]]);
  await expect(samples.next()).resolves.toEqual({ done: false, value: 'b' });
  await expect(samples.next()).rejects.toThrow('measurement failed');
  await expect(samples.next()).resolves.toEqual({ done: true, value: undefined });
  expect(measure.mock.calls).toEqual([
    ['a', 0, 0],
    ['b', 1, 0],
    ['b', 1, 1],
  ]);
});
