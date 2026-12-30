import { readFileSync } from 'node:fs';
import { buildPositionIndex, buildScopeTree, lookupLexicalName } from 'gitnexus-shared';
import { expect, it } from 'vitest';
import { goProvider } from '../../../../src/core/ingestion/languages/go.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';

const fixture = new URL('../../../fixtures/go-type-switch-binding/main.go', import.meta.url);
const source = readFileSync(fixture, 'utf8');

it('binds writes and closure captures to each type-switch clause and reads the guard in its enclosing scope', () => {
  const file = 'main.go';
  const parsed = extractParsedFile(goProvider, source, file);
  if (!parsed) throw new Error('Go scope extraction failed for the type-switch fixture');
  const scopes = buildScopeTree(parsed.scopes);
  const positions = buildPositionIndex(parsed.scopes);
  const lines = source.split('\n');
  const lookup = (row: number, col: number) => {
    const startLine = row + 1;
    const start = positions.atPosition(file, startLine, col);
    if (!start) throw new Error(`Missing scope at ${file}:${startLine}:${col}`);
    return lookupLexicalName(
      start,
      'x',
      { scopes },
      {
        purpose: 'value',
        position: { startLine, startCol: col },
      },
    );
  };
  const atSpelling = (spelling: string) => {
    const row = lines.findIndex((line) => line.includes(spelling));
    const col = lines[row]?.indexOf(spelling);
    if (col === undefined || col < 0) throw new Error(`Missing fixture source ${spelling}`);
    return lookup(row, col + spelling.indexOf('x'));
  };
  const outer = atSpelling('outer := &x').scope;
  expect(outer).toBeDefined();
  for (const spelling of ['x.(type)', 'id(x)', 'x = D(999)']) {
    expect(atSpelling(spelling).scope?.id).toBe(outer?.id);
  }
  for (const [label, expectedType] of [
    ['case A:', 'A'],
    ['case B, C:', 'Value'],
    ['case nil:', 'Value'],
    ['default:', 'Value'],
  ]) {
    const row = lines.findIndex((line) => line.trim() === label);
    const clause = parsed.scopes.find(
      (scope) => scope.kind === 'Block' && scope.range.startLine === row + 1,
    );
    if (!clause) throw new Error(`Missing scope for ${label}`);
    const uses = lines.slice(row + 1, clause.range.endLine).flatMap((line, i) => {
      const col = /\bx\b/.exec(line)?.index;
      return col === undefined ? [] : [lookup(row + i + 1, col)];
    });
    expect(uses.length).toBeGreaterThanOrEqual(2);
    for (const use of uses) {
      expect(use.scope?.id).toBe(clause.id);
      expect(use.typeBinding?.rawName).toBe(expectedType);
    }
  }
});
