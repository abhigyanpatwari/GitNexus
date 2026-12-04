/**
 * `impact-for-symbols` (#1901): the pure part of the contract, input
 * validation and the grouping/ordering of membership rows. No engine here.
 */
import { describe, expect, it } from 'vitest';
import {
  MAX_INPUT_SYMBOL_IDS,
  MAX_SYMBOL_ID_LENGTH,
  groupProcessRows,
  parseImpactForSymbolsRequest,
  type ProcessMembershipRow,
} from '../../src/mcp/local/impact-for-symbols.js';

const codeOf = (r: unknown) => (r as { error?: { code: string } }).error?.code;

describe('parseImpactForSymbolsRequest', () => {
  it('defaults mode to direct and de-duplicates ids in first-appearance order', () => {
    expect(parseImpactForSymbolsRequest({ symbolIds: ['b', 'a', 'b', 'c', 'a'] })).toEqual({
      mode: 'direct',
      symbolIds: ['b', 'a', 'c'],
    });
  });

  it('keeps a valid expectedCommit', () => {
    expect(parseImpactForSymbolsRequest({ symbolIds: ['a'], expectedCommit: 'abc1234' })).toEqual({
      mode: 'direct',
      symbolIds: ['a'],
      expectedCommit: 'abc1234',
    });
  });

  it.each([
    { label: 'not an array', input: { symbolIds: 'a' }, code: 'invalid-input' },
    { label: 'missing', input: {}, code: 'invalid-input' },
    { label: 'empty', input: { symbolIds: [] }, code: 'empty-symbol-ids' },
    { label: 'blank id', input: { symbolIds: ['a', '  '] }, code: 'invalid-symbol-id' },
    { label: 'empty-string id', input: { symbolIds: [''] }, code: 'invalid-symbol-id' },
    { label: 'non-string id', input: { symbolIds: ['a', 7] }, code: 'invalid-symbol-id' },
    {
      label: 'upstream mode',
      input: { symbolIds: ['a'], mode: 'upstream' },
      code: 'unsupported-mode',
    },
    { label: 'null mode', input: { symbolIds: ['a'], mode: null }, code: 'unsupported-mode' },
    {
      label: 'empty expectedCommit',
      input: { symbolIds: ['a'], expectedCommit: '' },
      code: 'invalid-expected-commit',
    },
    {
      label: 'non-string expectedCommit',
      input: { symbolIds: ['a'], expectedCommit: 1 },
      code: 'invalid-expected-commit',
    },
  ])('rejects $label with code $code', ({ input, code }) => {
    const result = parseImpactForSymbolsRequest(input);
    expect(codeOf(result)).toBe(code);
    expect((result as { error: { message: string } }).error.message).toBeTruthy();
  });

  it('rejects an id over the length cap but accepts one at the cap', () => {
    expect(
      codeOf(parseImpactForSymbolsRequest({ symbolIds: ['x'.repeat(MAX_SYMBOL_ID_LENGTH + 1)] })),
    ).toBe('invalid-symbol-id');
    expect(
      codeOf(parseImpactForSymbolsRequest({ symbolIds: ['x'.repeat(MAX_SYMBOL_ID_LENGTH)] })),
    ).toBeUndefined();
  });

  it('says upstream is not implemented in the unsupported-mode message', () => {
    const result = parseImpactForSymbolsRequest({ symbolIds: ['a'], mode: 'upstream' });
    expect((result as { error: { message: string } }).error.message).toMatch(/upstream/i);
  });

  it('rejects more than the input cap but accepts exactly the cap', () => {
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `id${i}`);
    expect(codeOf(parseImpactForSymbolsRequest({ symbolIds: ids(MAX_INPUT_SYMBOL_IDS + 1) }))).toBe(
      'too-many-symbol-ids',
    );
    expect(
      codeOf(parseImpactForSymbolsRequest({ symbolIds: ids(MAX_INPUT_SYMBOL_IDS) })),
    ).toBeUndefined();
  });
});

const row = (pid: string, nodeId: string, step: number): ProcessMembershipRow => ({
  nodeId,
  pid,
  label: `Flow ${pid}`,
  processType: 'intra_community',
  stepCount: 4,
  step,
});

describe('groupProcessRows', () => {
  const names = new Map<string, string | null>([
    ['n1', 'alpha'],
    ['n2', 'beta'],
    ['n3', null],
  ]);

  it('orders processes by id and steps by step then symbol id, and fills symbol names', () => {
    const { processes, total } = groupProcessRows(
      [row('p2', 'n2', 1), row('p1', 'n2', 3), row('p1', 'n1', 3), row('p1', 'n1', 1)],
      names,
    );
    expect(total).toBe(2);
    expect(processes.map((p) => p.id)).toEqual(['p1', 'p2']);
    expect(processes[0]).toEqual({
      id: 'p1',
      name: 'Flow p1',
      processType: 'intra_community',
      stepCount: 4,
      changedSteps: [
        { symbolId: 'n1', symbolName: 'alpha', step: 1 },
        { symbolId: 'n1', symbolName: 'alpha', step: 3 },
        { symbolId: 'n2', symbolName: 'beta', step: 3 },
      ],
    });
  });

  it('uses code-unit order, not locale order', () => {
    const { processes } = groupProcessRows([row('b', 'n1', 1), row('B', 'n1', 1)], names);
    expect(processes.map((p) => p.id)).toEqual(['B', 'b']);
  });

  it('falls back to the id when the symbol has no name', () => {
    const { processes } = groupProcessRows([row('p1', 'n3', 1), row('p1', 'zz', 2)], names);
    expect(processes[0].changedSteps.map((s) => s.symbolName)).toEqual(['n3', 'zz']);
  });

  it('drops exact duplicate (process, symbol, step) rows but keeps distinct steps', () => {
    const { processes } = groupProcessRows(
      [row('p1', 'n1', 1), row('p1', 'n1', 1), row('p1', 'n1', 2)],
      names,
    );
    expect(processes[0].changedSteps.map((s) => s.step)).toEqual([1, 2]);
  });

  it('falls back to processLabel when heuristicLabel is empty', () => {
    const { processes } = groupProcessRows(
      [
        { ...row('p1', 'n1', 1), label: '', processLabel: 'Fallback P1' },
        { ...row('p2', 'n1', 1), label: '', processLabel: '' },
      ],
      names,
    );
    expect(processes.map((p) => [p.id, p.name])).toEqual([
      ['p1', 'Fallback P1'],
      ['p2', ''],
    ]);
  });

  it('cuts the listing at the cap but keeps the total', () => {
    const rows = ['p3', 'p1', 'p2', 'p4'].map((pid) => row(pid, 'n1', 1));
    const { processes, total } = groupProcessRows(rows, names, 2);
    expect(total).toBe(4);
    expect(processes.map((p) => p.id)).toEqual(['p1', 'p2']);
  });
});
