public class Invalid {
    public string BadArrayInitializer() => Receiver.Reference(new int[]{"x"});
    public string BadConstructor() => Receiver.BaseOnly((Derived)new Derived("x"));
    public string BadNullable(int? value) => Receiver.Structure(value);
    public string Overflow() => Receiver.Structure(checked((byte)300));
    public string ObjectConstraint() => Receiver.Structure(default(object));
    public string BadRef() { int value = 0; return Receiver.Any(ref value); }
    public string BadName() => Receiver.Any(missing: 1);
    public string BadBox(Window value) => Receiver.Any(value);
    public string BadInferred(Window value) => Receiver.Inferred(value);
    public string NoInference() => Receiver.Inferred(null);
    public string BadReference() => Receiver.Reference(4);
    public string BadStructure() => Receiver.Structure("text");
    public string BadBase() => Receiver.BaseOnly(2);
    public string BadInterface(Base value) => Receiver.Tag(value);
    public string BadNumber(Receiver r) => r.Select(5);
    public string BadArity(Receiver r) => r.Select();
    public string BadElement(Receiver r) => r.Consume(2);
    public string BadArray(Receiver r, int[] values) => r.Consume(values);
    public string MissingPrefix(Receiver r) => r.Required();
}
public partial class PartialCalls {
    public string BadPartial() => this.Across("text");
}

public class ReviewNegative : ReviewCalls {
    public class ArgumentException { }
    public string UnrelatedException(ArgumentException value) => ReviewCalls.ExceptionOnly(value);
    public EmptyValue BadStruct() => new EmptyValue(1);
    public string MissingInstance() {
        static string ReadStatic() => this.InstanceValue();
        return ReadStatic();
    }
}

public class InvalidBoundary { public string ValueConstraint(ReviewGeneric<int> value) => value.Label(); }

public class ProtectedImplementer : IProtectedSource {
    public static string IllegalProtected(IProtectedSource self) => self.ProtectedMember();
}

public class MemberBase {
    protected int Number { get; }
    public int Hidden { private get; set; }
}
public class ForeignSubtype : MemberBase {}
public class MemberChild : MemberBase {
    public string ReadThroughBase(MemberBase value) => ReviewPicks.Pick(value.Number);
    public string WrongReceiver(ForeignSubtype value) => ReviewPicks.Pick(value.Number);
    public string HiddenGetter() => ReviewPicks.Pick(Hidden);
}
