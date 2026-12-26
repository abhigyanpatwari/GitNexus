import type { ScopeResolutionIndexes } from '../../../../src/core/ingestion/model/scope-resolution-indexes.js';
import { describe, it, expect } from 'vitest';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { goScopeResolver } from '../../../../src/core/ingestion/languages/go/scope-resolver.js';
import { populateGoRangeBindings } from '../../../../src/core/ingestion/languages/go/range-binding.js';
import { createGoTypeConversionRefiner } from '../../../../src/core/ingestion/languages/go/type-conversions.js';
import type { ParsedFile } from 'gitnexus-shared';
import { finalizeScopeModel } from '../../../../src/core/ingestion/finalize-orchestrator.js';

function parseGo(src: string, path = 'main.go'): ParsedFile {
  const p = extractParsedFile(goScopeResolver.languageProvider, src, path);
  if (p === undefined) throw new Error(`scope extraction failed for ${path}`);
  goScopeResolver.populateOwners(p);
  return p;
}

function makeEmptyIndexes(): ScopeResolutionIndexes {
  return finalizeScopeModel([]);
}

it('leaves conversion sites unchanged when source text is unavailable', () => {
  const parsed = parseGo('package main\ntype Count int\nfunc use() { _ = Count(1) }');
  const indexes = finalizeScopeModel([parsed]);
  const module = parsed.scopes.find((scope) => scope.kind === 'Module');
  if (!module) throw new Error('Expected a Go module scope');
  const modules = new Map([[parsed.filePath, module]]);
  const refine = createGoTypeConversionRefiner(indexes, modules, new Map());
  expect(parsed.referenceSites.some((site) => site.kind === 'call' && site.name === 'Count')).toBe(
    true,
  );
  const proven = new Map();
  expect(refine(parsed.filePath, parsed.referenceSites, new Map(), proven).size).toBe(0);
  expect(proven.size).toBe(0);
});

describe('Go range binding — null guard (#1346, #1366)', () => {
  it('does not crash on plain for loop (no range_clause)', () => {
    const src = `package main
func main() {
  for i := 0; i < 10; i++ {
    _ = i
  }
}`;
    const parsed = parseGo(src);
    const fileContents = new Map<string, string>([['main.go', src]]);
    // Before fix: rangeClause was undefined, checked with === null,
    // then rangeClause.namedChildren crashed.
    expect(() =>
      populateGoRangeBindings([parsed], makeEmptyIndexes(), { fileContents }),
    ).not.toThrow();
  });

  it('does not crash on for-range without expression_list', () => {
    // Single variable range without comma: for v := range ch
    const src = `package main
func main() {
  ch := make(chan int)
  for v := range ch {
    _ = v
  }
}`;
    const parsed = parseGo(src);
    const fileContents = new Map<string, string>([['main.go', src]]);
    expect(() =>
      populateGoRangeBindings([parsed], makeEmptyIndexes(), { fileContents }),
    ).not.toThrow();
  });

  it('does not crash on for-range over map with blank identifier', () => {
    const src = `package main
func main() {
  m := map[string]int{"a": 1}
  for _, v := range m {
    _ = v
  }
}`;
    const parsed = parseGo(src);
    const fileContents = new Map<string, string>([['main.go', src]]);
    expect(() =>
      populateGoRangeBindings([parsed], makeEmptyIndexes(), { fileContents }),
    ).not.toThrow();
  });

  it('does not crash on for-range with type alias target', () => {
    const src = `package main
type Users []string
func main() {
  var users Users
  for _, u := range users {
    _ = u
  }
}`;
    const parsed = parseGo(src);
    const fileContents = new Map<string, string>([['main.go', src]]);
    expect(() =>
      populateGoRangeBindings([parsed], makeEmptyIndexes(), { fileContents }),
    ).not.toThrow();
  });

  it('does not crash on nested for loops mixing plain and range', () => {
    const src = `package main
func main() {
  items := []string{"a", "b"}
  for i := 0; i < len(items); i++ {
    for _, v := range items {
      _ = v
    }
  }
}`;
    const parsed = parseGo(src);
    const fileContents = new Map<string, string>([['main.go', src]]);
    expect(() =>
      populateGoRangeBindings([parsed], makeEmptyIndexes(), { fileContents }),
    ).not.toThrow();
  });
});
