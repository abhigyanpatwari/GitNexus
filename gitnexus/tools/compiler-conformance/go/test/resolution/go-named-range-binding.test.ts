import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, FIXTURES, it } from '../../../support/fixtures.js';
import { finalizeScopeModel } from '../../../../../dist/core/ingestion/finalize-orchestrator.js';
import { getGoParser } from '../../../../../dist/core/ingestion/languages/go/query.js';
import { populateGoRangeBindings } from '../../../../../dist/core/ingestion/languages/go/range-binding.js';
import { goScopeResolver } from '../../../../../dist/core/ingestion/languages/go/scope-resolver.js';
import { extractParsedFile } from '../../../../../dist/core/ingestion/scope-extractor-bridge.js';
import { sourceRangeKey } from '../../../../../dist/core/ingestion/utils/ast-helpers.js';

function rangeFacts(fixture: string) {
  const path = `${fixture}/main.go`;
  const source = readFileSync(join(FIXTURES, 'go-named-range', path), 'utf8');
  const tree = getGoParser().parse(source);
  const file = extractParsedFile(goScopeResolver.languageProvider, source, path, undefined, tree);
  if (!file) throw new Error(`could not parse ${path}`);
  const indexes = finalizeScopeModel([file]);
  populateGoRangeBindings([file], indexes, {
    fileContents: new Map([[path, source]]),
    treeCache: { get: () => tree },
  });
  const scopes = new Map(file.scopes.map((scope) => [sourceRangeKey(scope.range), scope]));
  return tree.rootNode.descendantsOfType('for_statement').map((loop) => {
    const body = loop.childForFieldName('body');
    const left = loop.namedChildren
      .find((node) => node.type === 'range_clause')
      ?.childForFieldName('left');
    if (!left || !body) throw new Error('incomplete range fixture');
    const scope = scopes.get(
      `${body.startPosition.row + 1}:${body.startPosition.column}-${body.endPosition.row + 1}:${body.endPosition.column}`,
    );
    if (!scope) throw new Error('range body has no scope');
    return left.namedChildren
      .filter((identifier) => identifier.text !== '_')
      .map(({ text }) => {
        const type = scope.typeBindings.get(text);
        if (!type) expect(scope.lexicalNames?.has(text)).toBe(true);
        return type?.rawName;
      });
  });
}

describe('Go named range collection type facts', () => {
  it('keeps predeclared integer, index and rune binders separate from named method owners', () => {
    expect(rangeFacts('invalid')).toEqual([['int'], ['int'], ['int'], ['rune'], ['int']]);
  });

  it('projects named key and element types, following aliases and locally scoped type declarations', () => {
    expect(rangeFacts('valid')).toEqual([
      ['Item'],
      ['Item'],
      ['int'],
      ['Item'],
      ['Key', 'Item'],
      ['Item'],
      ['Key'],
      ['Counter'],
    ]);
  });
});
