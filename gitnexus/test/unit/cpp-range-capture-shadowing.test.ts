import { describe, expect, it } from 'vitest';
import { SupportedLanguages } from '../../src/config/supported-languages.js';
import { populateCppRangeBindings } from '../../src/core/ingestion/languages/cpp/range-bindings.js';
import { getCppParser } from '../../src/core/ingestion/languages/cpp/query.js';
import { isLanguageAvailable } from '../../src/core/tree-sitter/parser-loader.js';

describe.skipIf(!isLanguageAvailable(SupportedLanguages.CPlusPlus))(
  'C++ range source lookup through lambda captures',
  () => {
    function bindingFor(capture: string, loopType = 'auto'): string | undefined {
      const filePath = 'fixture.cpp';
      const source = `void visit(std::vector<User> xs, std::vector<Order> orders) {
        auto loop = [${capture}]() mutable {
          for (${loopType}& item : xs) { item.save(); }
        };
        loop();
      }`;
      const tree = getCppParser().parse(source);
      expect(tree.rootNode.hasError).toBe(false);
      const [rangeFor] = tree.rootNode.descendantsOfType('for_range_loop');
      const typeBindings = new Map<string, { rawName: string }>();
      const scope = {
        id: 'loop',
        range: {
          startLine: rangeFor.startPosition.row + 1,
          startCol: rangeFor.startPosition.column,
          endLine: rangeFor.endPosition.row + 1,
          endCol: rangeFor.endPosition.column,
        },
        typeBindings,
      };
      const parsed = { filePath, scopes: [scope] };
      populateCppRangeBindings(
        [parsed] as unknown as Parameters<typeof populateCppRangeBindings>[0],
        {} as Parameters<typeof populateCppRangeBindings>[1],
        { fileContents: new Map([[filePath, source]]), treeCache: new Map([[filePath, tree]]) },
      );
      return typeBindings.get('item')?.rawName;
    }

    it.each(['xs', '&xs', 'other = orders, xs'])(
      'preserves the outer type for an ordinary capture [%s]',
      (capture) => expect(bindingFor(capture)).toBe('User'),
    );
    it.each(['xs = std::vector<Order>{}', '&xs = orders'])(
      'does not use the shadowed outer type for an init-capture [%s]',
      (capture) => expect(bindingFor(capture)).toBeUndefined(),
    );
    it('preserves a type explicitly written on the loop variable', () => {
      expect(bindingFor('&xs = orders', 'Order')).toBe('Order');
    });
  },
);
