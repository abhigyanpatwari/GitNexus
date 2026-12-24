import { expect, it, getRelationships, useFixture } from '../../../support/fixtures.js';

const source = `using System;
public static class Extensions {
  public static bool Equals(this int[] a, int obj) => false;
  public static bool Equals(this string[] a, string obj) => false;
  public static bool Equals(this long[] a, Span<int> obj) => true;
  public static bool Equals(this byte[] a, Shadow.Span<int> obj) => false;
  public static void SetValue(this int[] a, int value, int index) {}
}
namespace Shadow { public struct Span<T> {} }
public class Calls {
  public bool Number(int[] a, int x) => a.Equals(x);
  public bool Named(int[] a, int x) => a.Equals(obj: x);
  public bool Text(string[] a, string? x) => a.Equals(x);
  public bool SpanCall(long[] a, Span<int> x) => a.Equals(x);
  public bool Boxable(byte[] a, Shadow.Span<int> x) => a.Equals(x);
  public void Set(int[] a, int x) => a.SetValue(x, 0);
}`;
const fixture = useFixture('csharp-array-object-members', { 'Input.cs': source });

it('prefers applicable framework members and checks span identity before allowing an extension', () => {
  const edges = getRelationships(fixture(), 'CALLS')
    .filter((edge) => edge.target === 'Equals' || edge.target === 'SetValue')
    .map((edge) => [edge.source, edge.target]);
  expect(edges).toEqual([['SpanCall', 'Equals']]);
});
