using System;

class Foo { }
class Bar { }
class Child : Foo { }

class Factory
{
    public Foo Field = new Foo();
    public Foo Prop => Field;
    public Foo Make() => Field;
    public Foo MakeWide(long n) => Field;
    public static string Text() => "x";
    public string Read(int n) => "x";
    public Foo Read(string n) => Field;
    public T Identity<T>(T value) => value;
    public string Same(int n) => "x";
    public string Same(string s) => s;
    public string Result(string s) => s;
    public string Tag(string s) => "instance:string";
    public string Tone(double n) => "double";
    public string Tone(object o) => "object";
    public string Limit(byte n) => "byte";
    public string Limit(object o) => "object";
    public string Rate(int? n) => "int?";
    public string Rate(object o) => "object";
}

static class Extensions
{
    public static Foo Result(this Factory f, int n) => f.Field;
    public static Foo FromExtension(this Factory f) => f.Field;
    public static string Tag(this Factory f, int n) => "extension:int";
}

static class S
{
    public static string U1(string s, int n) => "string,int";
    public static string U1(Foo f, long n) => "Foo,long";
    public static string U3(Foo f, string t) => "Foo,string";
    public static string U3(Bar b, object t) => "Bar,object";
    public static string Pick(string s) => "string";
    public static string Pick(Foo f) => "Foo";
    public static string Number(int n) => "int";
    public static string Number(long n) => "long";
    public static string Real(float n) => "float";
    public static string Real(double n) => "double";
    public static string Real(decimal n) => "decimal";
    public static string Wide(long n) => "long";
    public static string Wide(float n) => "float";
    public static string Numeric(ulong n) => "ulong";
    public static string Numeric(double n) => "double";
    public static string Mix(decimal x, long n) => "decimal,long";
    public static string Mix(double x, int n) => "double,int";
    public static string Lifted(long? n, object o) => "long?,object";
    public static string Lifted(float n, string s) => "float,string";
    public static string Mixed(Foo f, int n) => "Foo,int";
    public static string Mixed(object o, long n) => "object,long";
    public static string Pair(Foo f, long n) => "Foo,long";
    public static string Pair(Bar b, int n) => "Bar,int";
    public static string Func(Func<string> f) => "Func<string>";
    public static string Func(Func<int> f) => "Func<int>";
}

partial class Host
{
    Factory Source() => new Factory();
    string GetName() => "x";
    Foo Prop => new Foo();
    int GetCount() => 5;
    string Value = "x";
}
