import { describe, expect, it } from 'vitest';
import { extract } from '../../../../src/core/ingestion/scope-extractor.js';
import { rustProvider } from '../../../../src/core/ingestion/languages/rust.js';
import { emitRustScopeCaptures } from '../../../../src/core/ingestion/languages/rust/captures.js';
import { rustWildcardCollisionNamespaces } from '../../../../src/core/ingestion/languages/rust/simple-hooks.js';

describe('struct shape in wildcard imports', () => {
  it('classifies every captured struct without scanning declaration ranges during import', () => {
    const path = 'src/items.rs';
    const count = 128;
    const source = Array.from(
      { length: count },
      (_, i) => `pub struct S${i} { pub value: usize }`,
    ).join('\n');
    const parsed = extract(emitRustScopeCaptures(source, path), path, rustProvider);
    let rangeReads = 0;
    const localDefs = parsed.localDefs.map((def) => ({
      ...def,
      get declarationRange() {
        rangeReads++;
        return def.declarationRange;
      },
    }));
    const workspace = {
      parsedFiles: [{ ...parsed, localDefs }],
      allFilePaths: new Set([path]),
      resolutionConfig: undefined,
    };
    const structs = localDefs.filter((def) => def.type === 'Struct');
    expect(structs).toHaveLength(count);
    for (const def of structs) {
      expect(rustWildcardCollisionNamespaces(def, 'src/reader.rs', workspace)).toEqual(['type']);
    }
    expect(rangeReads).toBe(0);
  });
});
