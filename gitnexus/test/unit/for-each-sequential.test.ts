import { expect, it } from 'vitest';
import { forEachSequential } from '../../src/lib/for-each-sequential.js';

it('waits for each native operation before starting the next', async () => {
  let signalEntered: () => void;
  let unblock: () => void;
  const entered = new Promise<void>((resolve) => {
    signalEntered = resolve;
  });
  const released = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const started: number[] = [];
  const pending = forEachSequential([1, 2], async (value) => {
    started.push(value);
    if (value === 1) {
      signalEntered();
      await released;
    }
  });
  await entered;
  try {
    expect(started).toEqual([1]);
  } finally {
    unblock();
  }
  await pending;
  expect(started).toEqual([1, 2]);
});

it('propagates the first failure without starting later operations', async () => {
  const failure = new Error('native operation failed');
  const started: number[] = [];
  await expect(
    forEachSequential([1, 2, 3], async (value) => {
      started.push(value);
      if (value === 2) throw failure;
    }),
  ).rejects.toBe(failure);
  expect(started).toEqual([1, 2]);
});
