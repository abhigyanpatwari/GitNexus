public class Valid {
    public string GoodBox() => Receiver.Any(checked(1 + 2));
    public string GoodName() => Receiver.Any(value: 1);
    public string GoodInferred() => Receiver.Inferred(0);
    public string GoodReference() => Receiver.Reference("text");
    public string GoodStructure() => Receiver.Structure(1);
    public string GoodBase(Derived value) => Receiver.BaseOnly(value);
    public string GoodInterface(Derived value) => Receiver.Tag(value);
    public string GoodString(Receiver r) => r.Select("a");
    public string GoodPair(Receiver r) => r.Select(1, 2);
    public string GoodArray(Receiver r, string[] values) => r.Consume(values);
    public string GoodEmpty(Receiver r) => r.Consume();
    public string GoodPrefix(Receiver r) => r.Required(1);
}
public class Expressions {
    public string Cast() => Receiver.BaseOnly((Derived)new Derived());
    public string NarrowCast() => Receiver.Structure((short)1);
    public string ConstLocal() { const int n = 1; return Receiver.Structure(n); }
    public string EnumMember() => Receiver.Structure(Choice.First);
    public string Array() => Receiver.Reference(new int[]{1});
}
public partial class PartialCalls {
    public string GoodPartial() => this.Across(1);
}
public class NullableArguments {
    public string GoodNullable(int? value) => Receiver.Inferred(value);
    public string NullableBox(int? value) => Receiver.Any(value);
    public string CheckedCast() => Receiver.Structure(checked((short)1));
    public string DefaultInt() => Receiver.Structure(default(int));
    public string DefaultObject() => Receiver.Reference(default(object));
    public string Minus() => Receiver.Structure(-1);
    public string MixedNamed(Receiver r) => r.Select(a: 1, 2);
    public string NativeCast(Receiver r) => r.Numbers((nint)1);
}

#nullable enable
public class ReviewConstants {
    public string ConstantField() => ReviewCalls.Narrow(ReviewCalls.Folded);
    public string LongField() => ReviewCalls.LongOnly(ReviewCalls.Widened);
}
public class ReviewPositive : ReviewCalls {
    public string NullableElements(Derived?[] values) => ReviewCalls.Covariant(values);
    public string FrameworkException(global::System.ArgumentException value) => ReviewCalls.ExceptionOnly(value);
    public string CapturedInstance() {
        string ReadInstance() => this.InstanceValue();
        return ReadInstance();
    }
}

public class BoundaryCalls {
    public string MinimumInt() => ReviewArguments.TakeInt(ReviewArguments.MinimumInt);
    public string MinimumLong() => ReviewArguments.TakeLong(ReviewArguments.MinimumLong);
    public string Reordered(int value) => ReviewArguments.Named(b: value, a: 1u);
    public string StaticConstructor() => Receiver.Reference((Initialised)new Initialised());
    public string NullableClass(ReviewGeneric<string?> value) => value.Label();
}

public class MoreArgumentCalls {
    public string InheritedProperty(ReviewChild x) => ReviewPicks.Pick(x.Number);
    public string HiddenProperty(ReviewHides x) => ReviewPicks.Pick(x.Number);
    public string EnumArgument() => ReviewPicks.Shade(Choice.First);
    public string ValueHidesEnum(ReviewEnumValue Choice) => ReviewPicks.Shade(Choice.First);
}
