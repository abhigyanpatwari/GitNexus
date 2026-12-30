import { describe, expect, it } from 'vitest';
import { interfaceDispatchReason } from '../../src/core/ingestion/scope-resolution/graph-bridge/edges.js';

describe('interfaceDispatchReason (#2836)', () => {
  it('rewrites interface-dispatch self-loops to interface-dispatch-self', () => {
    expect(interfaceDispatchReason('interface-dispatch', 'Method:a', 'Method:a')).toBe(
      'interface-dispatch-self',
    );
  });

  it('leaves interface-dispatch unchanged for distinct caller and target', () => {
    expect(interfaceDispatchReason('interface-dispatch', 'Method:a', 'Method:b')).toBe(
      'interface-dispatch',
    );
  });

  it('does not rewrite other reasons even when ids match', () => {
    expect(interfaceDispatchReason('global', 'Method:a', 'Method:a')).toBe('global');
    expect(interfaceDispatchReason('import-resolved', 'Method:a', 'Method:a')).toBe(
      'import-resolved',
    );
  });

  it('leaves an already-marked self reason unchanged', () => {
    expect(interfaceDispatchReason('interface-dispatch-self', 'Method:a', 'Method:a')).toBe(
      'interface-dispatch-self',
    );
  });
});
