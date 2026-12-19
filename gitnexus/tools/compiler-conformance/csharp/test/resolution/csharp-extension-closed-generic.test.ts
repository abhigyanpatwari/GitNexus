import { describe, expect, it } from '../../../support/fixtures.js';
import { getRelationships, useFixture } from '../../../support/fixtures.js';
import type { PipelineResult } from '../../../support/fixtures.js';
import { isLanguageAvailable } from '../../../../../dist/core/tree-sitter/parser-loader.js';
import { SupportedLanguages } from '../../../../../dist/config/supported-languages.js';

const soloCalls = (result: PipelineResult) =>
  getRelationships(result, 'CALLS')
    .filter((edge) => edge.target === 'Solo')
    .map((edge) => `${edge.source} -> ${edge.rel.targetId.split(':').at(-1)}`)
    .sort();

describe.skipIf(!isLanguageAvailable(SupportedLanguages.CSharp))(
  'C#: a closed generic `this` type only matches its own instantiation',
  () => {
    const closedOnly = useFixture('csharp-extension-closed-generic', {
      'Box.cs': 'public class Box<T> { }\n',
      'Ext.cs':
        'public static class Ext {\n  public static string Solo(this Box<int> b) => "";\n}\n',
      'Use.cs':
        'using System;\n' +
        'public static class Use {\n' +
        '  public static string Wrong(Box<string> b) => b.Solo();\n' +
        '  public static string Right(Box<int> b) => b.Solo();\n' +
        '  public static string Spelled(Box<Int32> b) => b.Solo();\n' +
        '}\n',
    });

    const pair = useFixture('csharp-extension-closed-open-pair', {
      'Box.cs': 'public class Box<T> { }\n',
      'Ext.cs':
        'public static class Closed {\n  public static string Solo(this Box<int> b) => "";\n}\n' +
        'public static class Open {\n  public static string Solo<T>(this Box<T> b) => "";\n}\n',
      'Use.cs':
        'public static class Use {\n' +
        '  public static string Ints(Box<int> b) => b.Solo();\n' +
        '  public static string Strings(Box<string> b) => b.Solo();\n' +
        '}\n',
    });

    it('does not bind a receiver with other type arguments', () => {
      expect(soloCalls(closedOnly())).toEqual(['Right -> Ext.Solo#1', 'Spelled -> Ext.Solo#1']);
    });

    it('binds the closed extension for its own instantiation and the open one otherwise', () => {
      expect(soloCalls(pair())).toEqual(['Ints -> Closed.Solo#1', 'Strings -> Open.Solo#1']);
    });
  },
);
