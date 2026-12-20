import { describe, expect, it } from 'vitest';
import { getCsharpParser } from '../../src/core/ingestion/languages/csharp/query.js';
import { isLanguageAvailable } from '../../src/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../src/config/supported-languages.js';
import {
  beginExtensionFacts,
  recordExtensionCall,
} from '../../src/core/ingestion/languages/csharp/extension-facts.js';

// An out declaration names new storage. A written predefined type travels with the
// argument, var is recorded as var and a written class name leaves the type open.
describe.skipIf(!isLanguageAvailable(SupportedLanguages.CSharp))(
  'C# out declaration arguments',
  () => {
    it.each([
      ['out int fresh', { mode: 'out', variable: 'fresh', storage: 'writable', type: 'int' }],
      ['out var fresh', { mode: 'out', variable: 'fresh', storage: 'writable', type: 'var' }],
      ['out Item fresh', { mode: 'out', variable: 'fresh', storage: 'writable', type: '' }],
      ['ref slot', { mode: 'ref', variable: 'slot', type: '' }],
    ])('records %s', (written, expected) => {
      const source = `class C { void M() { t.W(${written}); } }`;
      const tree = getCsharpParser().parse(source);
      const call = tree.rootNode.descendantsOfType('invocation_expression')[0];
      const args = call.childForFieldName('arguments')?.namedChildren ?? [];
      const name = call.childForFieldName('function')?.childForFieldName('name');
      if (!name) throw new Error('missing member name');
      const facts = beginExtensionFacts('C.cs');
      recordExtensionCall(
        facts,
        name,
        args,
        [''],
        args.map((arg) => arg.lastNamedChild ?? undefined),
        () => '',
        () => undefined,
      );
      const [recorded] = Object.values(facts.calls)[0];
      expect(recorded).toMatchObject(expected);
    });
  },
);
