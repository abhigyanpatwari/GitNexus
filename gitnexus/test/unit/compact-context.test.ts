import { describe, expect, it } from 'vitest';
import { formatCompactContext } from '../../src/cli/compact-context.js';

describe('formatCompactContext', () => {
  it('keeps the notice that the full result was already cut', () => {
    const symbol = { uid: 'Function:a.ts:a', name: 'a', filePath: 'a.ts', kind: 'Function' };
    const result = { symbol, incoming: { calls: [symbol] }, outgoing: {}, processes: [] };

    const cut = { ...result, truncated: true, truncated_sections: ['incoming'] };

    const preview = JSON.parse(formatCompactContext(cut, 3));
    expect(preview).not.toHaveProperty('hint');
    expect(preview).toMatchObject({
      truncated: true,
      truncated_sections: ['incoming'],
    });
    expect(JSON.parse(formatCompactContext(result, 3))).not.toHaveProperty('truncated');
  });
});
