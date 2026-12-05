import { describe, expect, it } from 'vitest';
import { definitionEndPosition } from '../../src/core/ingestion/workers/definition-range.js';
import type { SyntaxNode } from '../../src/core/ingestion/utils/ast-helpers.js';

const node = (row: number) => ({ endPosition: { row, column: 0 } }) as unknown as SyntaxNode;

describe('definitionEndPosition', () => {
  it('has no end for a definition without a node', () => {
    expect(definitionEndPosition({}, undefined, 'Function')).toBeUndefined();
  });

  it('uses the end of the captured node when the provider has no override', () => {
    expect(definitionEndPosition({}, node(3), 'Function')).toEqual({ row: 3, column: 0 });
  });

  it('uses the end of the captured node when the override declines', () => {
    const provider = { definitionEndPosition: () => undefined };
    expect(definitionEndPosition(provider, node(3), 'Method')).toEqual({ row: 3, column: 0 });
  });

  it("uses the provider's end and passes it the node and label", () => {
    const seen: unknown[] = [];
    const provider = {
      definitionEndPosition: (n: SyntaxNode, label: string) => {
        seen.push(n, label);
        return { row: 9, column: 1 };
      },
    };
    const captured = node(3);
    expect(definitionEndPosition(provider, captured, 'Method')).toEqual({ row: 9, column: 1 });
    expect(seen).toEqual([captured, 'Method']);
  });
});
