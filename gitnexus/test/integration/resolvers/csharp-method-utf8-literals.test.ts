import { describe, expect, it } from 'vitest';
import { usePersistedMethodCalls } from '../../helpers/persisted-method-calls.js';

const source = `public static class Utf8Calls {
    public static string Pick(string text) => "string";
    public static string Pick(System.ReadOnlySpan<byte> bytes) => "ReadOnlySpan<byte>";
    public static string Pick(System.ReadOnlySpan<char> chars) => "ReadOnlySpan<char>";
    public static string Plain() => Pick("u8");
    public static string Quoted() => Pick("a"u8);
    public static string Verbatim() => Pick(@"a"U8);
    public static string Raw() => Pick("""a"""u8);
}`;

const rejected = `public static class Rejected {
    public static int Pick(string text) => 1;
    public static int Pick(object value) => 2;
    public static int Bytes() => Pick("a"u8);
}`;

describe('C# UTF-8 string literals in ordinary method calls', () => {
  const calls = usePersistedMethodCalls({ 'Utf8.cs': source, 'Rejected.cs': rejected });

  it('binds a string containing the text u8 to string', () => {
    expect(calls.targetsOf('Method:Utf8.cs:Utf8Calls.Plain#0')).toEqual([
      'Method:Utf8.cs:Utf8Calls.Pick#1~string',
    ]);
  });

  it.each(['Quoted', 'Verbatim', 'Raw'])('keeps %s bytes out of the string overload', (method) => {
    const targets = calls.targetsOf(`Method:Utf8.cs:Utf8Calls.${method}#0`);
    expect([[], ['Method:Utf8.cs:Utf8Calls.Pick#1~System.ReadOnlySpan<byte>']]).toContainEqual(
      targets,
    );
  });

  it('rejects UTF-8 bytes when both candidates require an unavailable conversion', () => {
    expect(calls.targetsOf('Method:Rejected.cs:Rejected.Bytes#0')).toEqual([]);
  });
});
