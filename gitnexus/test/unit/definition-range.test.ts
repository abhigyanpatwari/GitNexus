import { describe, expect, it } from 'vitest';
import {
  definitionEndPosition,
  storedDefinitionRange,
} from '../../src/core/ingestion/workers/definition-range.js';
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

describe('storedDefinitionRange', () => {
  const mapRow = (row: number) => row + 10;

  it('uses the mapped end of a capture or its recorded start when there is no node', () => {
    expect(storedDefinitionRange({}, node(2), 'Method', 11, mapRow)).toEqual({ endLine: 12 });
    expect(storedDefinitionRange({}, undefined, 'Method', 11, mapRow)).toEqual({ endLine: 11 });
  });

  it('extends through unshared rows while preserving a multiline signature', () => {
    const source = [0, 40] as const;
    const provider = {
      definitionEndPosition: () => ({ row: 3, column: 7, sharedLineSource: source }),
    };
    expect(storedDefinitionRange(provider, node(0), 'Function', 10, mapRow)).toEqual({
      endLine: 12,
      sharedLineSource: source,
    });
    expect(storedDefinitionRange(provider, node(3), 'Function', 10, mapRow)).toEqual({
      endLine: 13,
      sharedLineSource: source,
    });
  });
});
