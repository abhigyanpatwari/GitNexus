using System;
using System.Collections.Generic;
using Generic = System.Collections.Generic;

public class Custom { }
public struct Token { }
public struct Other { }
public static class Extensions {
    public static string SelectArray(this Custom[] xs) => "custom";
    public static string Maybe(this Token?[] xs) => "nullable";
    public static string Plain(this Token[] xs) => "plain";
    public static string Reference(this object[] xs) => "references";
    public static string Nested(this IEnumerable<string>[] xs) => "nested";
    public static string Sequence(this IEnumerable<object> xs) => "sequence";
    public static string Same(this Generic.IReadOnlyList<int> xs) => "read";
    public static string Mutable(this System.Collections.Generic.ICollection<object> xs) => "mutable";
    public static string GetValue(this int[] xs, int index) => "extension";
    public static string GetValue(this int[] xs, string label) => "label";
    public static string GetValue(this int[,] xs, int index1, int index2) => "extension";
    public static string SetValue(this int[] xs, int value, int index) => "extension";
    public static string CopyTo(this int[] xs, int[] array, int index) => "extension";
}
public static class Fallback {
    public static string SelectArray(this object xs) => "fallback";
    public static string Maybe(this object xs) => "fallback";
    public static string Plain(this object xs) => "fallback";
    public static string Reference(this object xs) => "fallback";
    public static string Nested(this object xs) => "fallback";
    public static string Sequence(this object xs) => "object";
}
public static class Calls {
    public static string Vectors(string[][] xs) => xs.Nested();
    public static string Values(int[][] xs) => xs.Nested();
    public static string Matrices(string[][,] xs) => xs.Nested();
    public static string Covariant(string[] xs) => xs.Sequence();
    public static string ValueArray(int[] xs) => xs.Sequence();
    public static string Matrix(string[,] xs) => xs.Sequence();
    public static string SameElement(int[] xs) => xs.Same();
    public static string MutableArray(string[] xs) => xs.Mutable();
    public static object Index(int[] xs) => xs.GetValue(0);
    public static object TwoIndices(int[,] xs) => xs.GetValue(index2: 0, index1: 0);
    public static string Label(int[] xs) => xs.GetValue(label: "first");
    public static void Assign(int[] xs) => xs.SetValue(index: 0, value: 42);
    public static void EscapedAssign(int[] xs) => xs.SetValue(@index: 0, @value: 43);
    public static object EscapedRead(int[,] xs) => xs.GetValue(@index2: 0, @index1: 0);
    public static string PrimitiveArray(int[] xs) => xs.SelectArray();
    public static string NullableArray(int?[] xs) => xs.SelectArray();
    public static string CustomArray(Custom[] xs) => xs.SelectArray();
    public static string StringArray(string[] xs) => xs.SelectArray();
    public static string ObjectArray(object[] xs) => xs.SelectArray();
    public static string NullableIdentity(Token?[] xs) => xs.Maybe();
    public static string NullableLocal() { Token?[] xs = new Token?[1]; return xs.Maybe(); }
    public static string AnnotatedReference(Custom?[] xs) => xs.SelectArray();
    public static string NoLift(Token[] xs) => xs.Maybe();
    public static string NoUnwrap(Token?[] xs) => xs.Plain();
    public static string OtherStruct(Other?[] xs) => xs.Maybe();
    public static string NoBox(Token?[] xs) => xs.Reference();
    public static string ReferenceArray(string[] xs) => xs.Reference();
    public static void Copy(int[] xs, int[] other) => xs.CopyTo(other, 0);
}
