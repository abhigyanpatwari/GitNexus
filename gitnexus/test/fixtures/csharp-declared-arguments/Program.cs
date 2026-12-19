using System;

partial class Host
{
    public string cU1() => S.U1(GetName(), 5);
    public string cU3() => S.U3(Prop, "t");
    public string cField() => S.Pick(Value);
    public string cThis() => S.Pick(this.Value);
    public string cInt() => S.Number(GetCount());
    public string cNonconstant() => S.Numeric(GetCount());
    public string cClass(Factory f) => S.Pick(f.Make());
    public string cInnerWiden(Factory f) => S.Pick(f.MakeWide(5));
    public string cVar(Factory f) { var v = f.Make(); return S.Pick(v); }
    public string cStatic() => S.Pick(Factory.Text());
    public string cChain() => S.Pick(Source().Make());
    public string cProperty(Factory f) => S.Pick(f.Prop);
    public string cReceiverField(Factory f) => S.Pick(f.Field);
    public string cOverload(Factory f) => S.Pick(f.Read(1));
    public string cSameReturn(Factory f) => S.Pick(f.Same(1));
    public string cGeneric(Factory f) => S.Pick(f.Identity(new Foo()));
    public string cExtensionResult(Factory f) => S.Pick(f.FromExtension());
    public string cDynamic(dynamic d) => S.Pick(d.Name);
    public string cShadow(object o) { if (o is Foo Value) return S.Pick(Value); return ""; }
    public string cLocal() { Foo GetName() => new Foo(); return S.Pick(GetName()); }
    public string cExtensionFallback(Factory f) => S.Pick(f.Result(1));
    public string cDynamicCall(Factory f) { dynamic n = 1; return S.Pick(f.Same(n)); }
    public string cEscaped() { Foo @Value = new Foo(); return S.Pick(Value); }
    public string cMixed() { Foo f = new Foo(); long n = 5; return S.Mixed(f, n); }
    public string cUserConversion(Child child) => S.Pair(child, 5);
    public string cNull(Factory f) => f.Rate(null);
    public string cDefault() => S.Number(default);
    public string cInterpolated() => S.Pick($"a{1}");
    public string cNameof() => S.Pick(nameof(Host));
    public string cLambda() => S.Func(() => "x");
    public string cIdentifier(Foo f) => S.Pick(f);
    public string cLong() => S.Number(5L);
    public string cUnsigned() => S.Number(3000000000);
    public string cBetter() => S.Wide(5);
    public string cTie() => S.Mix(1, 1);
    public string cLiftedChoice() => S.Lifted(GetCount(), "x");
    public string cDecimal() => S.Real(5m);
    public string cExtension(Factory f) => f.Tag(5);
    public string cInstance(Factory f) => f.Tag("x");
    public string cConstant(Factory f) => f.Limit(1000);
    public string cFloat(Factory f) => f.Tone(1.5f);
}

static class Program
{
    static void Main()
    {
        var host = new Host();
        var factory = new Factory();
        foreach (var method in typeof(Host).GetMethods())
        {
            if (!method.Name.StartsWith("c", StringComparison.Ordinal)) continue;
            var parameters = method.GetParameters();
            object arg = new Foo();
            if (parameters.Length > 0 && parameters[0].ParameterType == typeof(Factory)) arg = factory;
            if (method.Name == "cUserConversion") arg = new Child();
            if (method.Name == "cDynamic") arg = new { Name = "x" };
            Console.WriteLine(method.Name + " " + method.Invoke(host, parameters.Length == 0 ? null : new[] { arg }));
        }
    }
}
