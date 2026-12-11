using System;
public class Receiver { }
public class Parent { }
public class Child : Parent { }
public static class Ext
{
    public static void NullableElements(this Receiver r, object?[] a) => Console.WriteLine(a.GetType());
    public static void Forward(this Receiver r, out int a) { a = 42; }
    public static void RefText(this Receiver r, ref string value) {}
    public static void RefTexts(this Receiver r, ref string[] values) {}
    public static void RefValues(this Receiver r, ref int[] values) {}
    public static void Exact(this Receiver r, string[] a) => Console.WriteLine("Ext.Exact(string[])");
    public static void Covariant(this Receiver r, params object[] a) => Console.WriteLine(a.GetType());
    public static void Ranked(this Receiver r, Parent[,] a) => Console.WriteLine("Ext.Ranked(Parent[,])");
    public static void Ranked(this Receiver r, Child[,] a) => Console.WriteLine("Ext.Ranked(Child[,])");
}
public delegate void Callback();
public interface IParent {}
public interface IChild : IParent {}
public class Both : IChild, IParent {}
public static class InterfaceExtensions {
    public static int Specific(this IParent value) => 1;
    public static int Specific(this IChild value) => 2;
}
public class Calls
{
    public static void NullableArray(Receiver r, string[] a) => r.NullableElements(a);
    public static void NullableStrings(Receiver r, string?[] a) => r.NullableElements(a);
    public static void OutForward(Receiver r, out int a) => r.Forward(out a);
    public static void NullableRef(Receiver r, ref string? value) => r.RefText(ref value);
    public static void NullableArrayRef(Receiver r, ref string?[]? values) => r.RefTexts(ref values);
    public static void DelegateArray(Receiver r, Callback[] callbacks) => r.NullableElements(callbacks);
    public static int RedundantInterfaces(Both value) => value.Specific();
    public static void ExactArray(Receiver r, string[] a) => r.Exact(a);
    public static void NormalParams(Receiver r, string[] a) => r.Covariant(a);
    public static void ExpandedParams(Receiver r, int[] a) => r.Covariant(a);
    public static void BestArray(Receiver r, Child[,] a) => r.Ranked(a);
    public static void Main() {
        var r = new Receiver();
        ExactArray(r, new string[0]); NormalParams(r, new string[0]);
        ExpandedParams(r, new int[0]); BestArray(r, new Child[0, 0]);
    }
}
