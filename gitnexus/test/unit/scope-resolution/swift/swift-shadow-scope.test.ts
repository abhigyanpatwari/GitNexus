/**
 * A local that reuses a parameter's name is not in scope inside its own
 * initializer (swiftc 6.4: in `let items = guests; items[0].marker()` only the
 * statements after the declaration see the local; the initializer and everything
 * before it still see the parameter). Whatever the initializer looks like
 * (alias, annotation, constructor, call, `var`), the shadow's type binding lands in
 * the block that starts where the declaration ends, never in the function scope.
 */
import { describe, it, expect } from 'vitest';
import { swiftProvider } from '../../../../src/core/ingestion/languages/swift.js';
import { extractParsedFile } from '../../../../src/core/ingestion/scope-extractor-bridge.js';
import { isLanguageAvailable } from '../../../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../src/config/supported-languages.js';

describe.skipIf(!isLanguageAvailable(SupportedLanguages.Swift))(
  'Swift shadow binding scope',
  () => {
    it.each([
      ['let items = guests', '[Guest]', 'parameter-annotation'],
      ['var items = guests', '[Guest]', 'parameter-annotation'],
      ['let items: [Guest] = guests', '[Guest]', 'annotation'],
      ['let items = Box()', 'Box', 'constructor-inferred'],
      // The unresolved shadow keeps the same sentinel used by indexed array bindings.
      ['let items = { () -> [Guest] in guests }()', '?', 'annotation'],
    ])('%s binds items only after the declaration', (declaration, shadowType, sourceKind) => {
      const source = `func f(_ items: [Item], _ guests: [Guest]) {\n    ${declaration}\n    items[0].marker()\n}\n`;
      const parsed = extractParsedFile(swiftProvider, source, 'shadow.swift', () => {});
      expect(parsed).toBeDefined();
      const bindings = parsed!.scopes.flatMap((scope) =>
        scope.typeBindings.has('items')
          ? [{ kind: scope.kind, range: scope.range, type: scope.typeBindings.get('items') }]
          : [],
      );
      const declarationEnd = 4 + declaration.length;
      const fn = bindings.find((b) => b.kind === 'Function');
      const block = bindings.find((b) => b.kind === 'Block');
      expect(fn?.type?.rawName).toBe('[Item]');
      expect(fn?.type?.source).toBe('parameter-annotation');
      expect(block?.range).toMatchObject({ startLine: 2, startCol: declarationEnd });
      expect(block?.type?.rawName).toBe(shadowType);
      expect(block?.type?.source).toBe(sourceKind);
      expect(bindings).toHaveLength(2);
    });
  },
);
