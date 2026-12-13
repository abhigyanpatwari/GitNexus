import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';
import { SupportedLanguages } from 'gitnexus-shared';
import { csharpProvider } from '../../../../../dist/core/ingestion/languages/csharp.js';
import { getCsharpParser } from '../../../../../dist/core/ingestion/languages/csharp/query.js';
import { extractParsedFile } from '../../../../../dist/core/ingestion/scope-extractor-bridge.js';

const types = `namespace Matrix;
public static class Witness { public static string Last; }
public static class Shelf {
 public class OpenClass(int value) {}
 internal class InternalClass(int value) {}
 internal struct InternalStruct(int value) {}
 internal record InternalRecord(int Value);
 internal record struct InternalRecordStruct(int Value);
 private class HiddenClass(int value) {}
 private struct HiddenStruct(int value) {}
 private record HiddenRecord(int Value);
 private record struct HiddenRecordStruct(int Value);
 public abstract class AbstractClass(int value) {}
 public abstract record AbstractRecord(int Value);
 public class DerivedClass() : AbstractClass(1) {}
 public record DerivedRecord() : AbstractRecord(1);
 public static object CaseInsideOpenClass() => new OpenClass(1);
 public static object CaseInsideInternalClass() => new InternalClass(1);
 public static object CaseInsideInternalStruct() => new InternalStruct(1);
 public static object CaseInsideInternalRecord() => new InternalRecord(1);
 public static object CaseInsideInternalRecordStruct() => new InternalRecordStruct(1);
 public static object CaseInsideHiddenClass() => new HiddenClass(1);
 public static object CaseInsideHiddenStruct() => new HiddenStruct(1);
 public static object CaseInsideHiddenRecord() => new HiddenRecord(1);
 public static object CaseInsideHiddenRecordStruct() => new HiddenRecordStruct(1);
 public static object CaseInsideDerivedClass() => new DerivedClass();
 public static object CaseInsideDerivedRecord() => new DerivedRecord();
}`;

describe('C# primary constructor visibility and type accessibility', () => {
  const calls = usePersistedMethodCalls({
    'Types.cs': types,
    'Calls.cs': `using static Matrix.Shelf;
namespace Matrix;
public static class Calls {
 public static object CaseSameInternalStruct() => new Shelf.InternalStruct(1);
 public static object CaseSameHiddenStruct() => new Shelf.HiddenStruct(1);
 public static object CaseSameAbstractClass() => new Shelf.AbstractClass(1);
 public static object CaseSameAbstractRecord() => new Shelf.AbstractRecord(1);
}`,
  });
  const owners = getCsharpParser()
    .parse(types)
    .rootNode.descendantsOfType(['class_declaration', 'struct_declaration', 'record_declaration']);
  const parsed = extractParsedFile(csharpProvider, types, 'Types.cs');

  it.each([
    ['InternalClass', 'public'],
    ['InternalStruct', 'public'],
    ['InternalRecord', 'public'],
    ['InternalRecordStruct', 'public'],
    ['HiddenClass', 'public'],
    ['HiddenStruct', 'public'],
    ['HiddenRecord', 'public'],
    ['HiddenRecordStruct', 'public'],
    ['AbstractClass', 'protected'],
    ['AbstractRecord', 'protected'],
  ])(
    'captures the primary constructor of %s as %s in both extraction paths',
    (name, visibility) => {
      const owner = owners.find((node) => node.childForFieldName('name')?.text === name);
      if (!owner) throw new Error(`Missing primary constructor owner ${name}`);
      const method = csharpProvider.methodExtractor
        ?.extract(owner, {
          filePath: 'Types.cs',
          language: SupportedLanguages.CSharp,
        })
        ?.methods.find((candidate) => candidate.name === name);
      const capture = parsed?.localDefs.find(
        (candidate) => candidate.type === 'Constructor' && candidate.qualifiedName === name,
      );
      expect([method?.visibility, capture?.valueNamespaceRestrictions]).toEqual([
        visibility,
        [visibility],
      ]);
    },
  );

  it.each([
    ['Types.cs:Shelf.CaseInsideInternalStruct', 'InternalStruct'],
    ['Types.cs:Shelf.CaseInsideHiddenStruct', 'HiddenStruct'],
    ['Calls.cs:Calls.CaseSameInternalStruct', 'InternalStruct'],
  ])('links %s to its primary constructor', (caller, name) => {
    expect(calls.targetsOf(`Method:${caller}#0`)).toEqual([
      `Constructor:Types.cs:${name}.${name}#1`,
    ]);
  });

  it.each([
    ['HiddenStruct', 'inaccessible type'],
    ['AbstractClass', 'abstract type'],
    ['AbstractRecord', 'abstract type'],
  ])('refuses a construction of %s from outside its domain', (name, detail) => {
    const callerId = `Method:Calls.cs:Calls.CaseSame${name}#0`;
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(expect.objectContaining({ callerId, detail }));
  });
});
