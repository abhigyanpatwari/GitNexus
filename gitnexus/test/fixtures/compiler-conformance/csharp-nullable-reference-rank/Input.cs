#nullable enable
using System;
public class Token {}
public class Base {}
public class Derived : Base {}
public static class Extensions {
    public static int Take(this Token t, object x) => 1;
    public static int Take(this Token t, int x) => 2;
    public static int Forward(this Token t, string x) => 3;
    public static int Forward(this Token t, object x) => 4;
    public static int Read(this Token t, object x) => 5;
    public static int Read(this Token t, IComparable x) => 6;
}
public class Calls {
    public int Choose(object value) => 1;
    public int Choose(int value) => 2;
    public int Text(string value) => 3;
    public int Text(object value) => 4;
    public int Compare(object? value) => 5;
    public int Compare(Base value) => 6;
    public int Rank(int value) => 7;
    public int Rank(object? value) => 8;
    public int Rank(string value) => 9;
    public int Boxed(Token t, string? x) => t.Take(x);
    public int Identity(Token t, string? x) => t.Forward(x);
    public int Interface(Token t, string? x) => t.Read(x);
    public int Direct(string? x) => Choose(x);
    public int Exact(string? x) => Text(x);
    public int KnownBase(Derived? x) => Compare(x);
    public int WithAlternatives(string? x) => Rank(x);
}
