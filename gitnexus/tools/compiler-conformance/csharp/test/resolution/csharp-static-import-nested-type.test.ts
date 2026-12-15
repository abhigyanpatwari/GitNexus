import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

const sources = {
  'Lib/Outer.cs': `namespace Vendor.Proto {
  public class Outer {
    public class Nested { }
    public class Built { public Built(int id) {} }
    public class Hidden { public Hidden(int id) {} }
    public class Twin { public Twin(int id) {} }
    public class Handle { public Handle(int id) {} }
  }
  public class Twin { public Twin(int id) {} }
}`,
  'Lib/Local.cs': `namespace Vendor.Local {
  public class Tools { public class Wrench { public Wrench(int id) {} } }
}`,
  'Lib/Base.cs': `namespace Game {
  public class Base { public class Handle { public Handle(int id) {} } }
}`,
  'Game/Globals.cs': `global using static Vendor.Proto.Outer;`,
  'Game/Painter.cs': `using static Vendor.Local.Tools;
namespace Game {
  public class Painter {
    public object Implicit() { return new Nested(); }
    public object Explicit() { return new Built(1); }
    public object FileImport() { return new Wrench(1); }
    public object NotTheNamespaceSibling() { return new Twin(1); }
  }
  public class Shadowing {
    public class Hidden { public Hidden(int id) {} }
    public object Own() { return new Hidden(1); }
  }
  public class Derived : Base {
    public object Inherited() { return new Handle(1); }
  }
}`,
};

describe('C# nested types imported by a using static in another file', () => {
  const calls = usePersistedMethodCalls(sources);

  it.each([
    ['Painter.Implicit', ['Class:Lib/Outer.cs:Nested']],
    ['Painter.Explicit', ['Constructor:Lib/Outer.cs:Built.Built#1']],
    ['Painter.FileImport', ['Constructor:Lib/Local.cs:Wrench.Wrench#1']],
    // The directive imports Outer's members, not the namespace around it.
    ['Painter.NotTheNamespaceSibling', ['Constructor:Lib/Outer.cs:Vendor.Proto.Outer.Twin.Twin#1']],
    ['Shadowing.Own', ['Constructor:Game/Painter.cs:Hidden.Hidden#1']],
    // Base.Handle outranks the imported Outer.Handle, so the import must not claim it.
    ['Derived.Inherited', ['Constructor:Lib/Base.cs:Handle.Handle#1']],
  ])('%s', (caller, targets) => {
    expect(calls.targetsOf(`Method:Game/Painter.cs:${caller}#0`)).toEqual(targets);
  });
});

describe('C# imported constructor name ambiguity', () => {
  const calls = usePersistedMethodCalls({
    'Types.cs': `namespace Lib {
  public class First { public class Cup {} }
  public class Second { public class Cup {} }
}
namespace Other { public class Cup {} }`,
    'Consumer.cs': `namespace Mixed {
  using static Lib.First;
  using Other;
  public class MixedImports { public object Make() => new Cup(); }
}
namespace Statics {
  using static Lib.First;
  using static Lib.Second;
  public class TwoStatics { public object Make() => new Cup(); }
}`,
  });

  it.each(['MixedImports', 'TwoStatics'])('refuses CS0104 in %s', (type) => {
    const caller = `Method:Consumer.cs:${type}.Make#0`;
    expect(calls.targetsOf(caller)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId: caller, name: 'Cup', reason: 'member-lookup-ambiguous' }),
    );
  });
});

describe('C# construction of nested types in scope through a static import', () => {
  const calls = usePersistedMethodCalls({
    'Types.cs': `namespace Lib {
  public class Crate {
    private class Secret {} protected class Shield {} class DefaultPrivate {}
    internal class Package {} private protected class Family {} protected internal class Kin {}
    public abstract class Abstract {} public static class Static {} public interface IShape {}
    public class Box<T> {} public class StructBox<T> where T : struct {} public class @class {}
  }
  public class Sibling {}
}
namespace Other { public class Secret {} }`,
    'Globals.cs': 'global using static global::Lib.Crate;',
    'Consumer.cs': `namespace Client {
  public class Use {
    public object PrivateType() => new Secret();
    public object DefaultAccess() => new DefaultPrivate();
    public object ProtectedType() => new Shield();
    public object PrivateProtected() => new Family();
    public object Internal() => new Package();
    public object ProtectedInternal() => new Kin();
    public object AbstractType() => new Abstract();
    public object StaticType() => new Static();
    public object InterfaceType() => new IShape();
    public object OpenGeneric() => new Box();
    public object WrongGeneric() => new Box<int,string>();
    public object Constructed() => new Box<int>();
    public object UnknownArgument() => new Box<Missing>();
    public object BadConstraint() => new StructBox<string>();
    public object Escaped() => new @class();
    public object NamespaceSibling() => new Sibling();
  }
  public class Derived : Lib.Crate {
    public object ProtectedAccess() => new Shield();
    public object FamilyAccess() => new Family();
  }
}
namespace Preference {
  using static Lib.Crate;
  using Other;
  public class Visible { public object Pick() => new Secret(); }
}`,
  });

  it.each([
    ['PrivateType', 'inaccessible type'],
    ['DefaultAccess', 'inaccessible type'],
    ['ProtectedType', 'inaccessible type'],
    ['PrivateProtected', 'inaccessible type'],
    ['AbstractType', 'abstract type'],
    ['StaticType', 'static type'],
    ['InterfaceType', 'interface'],
    ['OpenGeneric', 'type argument count'],
    ['WrongGeneric', 'type argument count'],
    ['UnknownArgument', 'type argument is unresolved'],
    ['BadConstraint', 'type argument violates its constraint'],
    ['NamespaceSibling', 'outside the static import'],
  ])('refuses %s and records the reason', (method, detail) => {
    const caller = `Method:Consumer.cs:Use.${method}#0`;
    expect(calls.targetsOf(caller)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId: caller, kind: 'suppressed', detail }),
    );
  });

  it.each([
    ['Use.Internal', 'Package'],
    ['Use.ProtectedInternal', 'Kin'],
    ['Use.Constructed', 'Box'],
    ['Use.Escaped', '@class'],
    ['Derived.ProtectedAccess', 'Shield'],
    ['Derived.FamilyAccess', 'Family'],
    ['Visible.Pick', 'Other.Secret'],
  ])('binds %s', (method, type) => {
    expect(calls.targetsOf(`Method:Consumer.cs:${method}#0`)).toEqual([`Class:Types.cs:${type}`]);
  });
});

describe('C# access to nested types from a referencing assembly', () => {
  const calls = usePersistedMethodCalls({
    'App/App.csproj': `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup><ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup></Project>`,
    'App/Consumer.cs': `using static Lib.Crate;
namespace App;
public class Derived : Lib.Crate {
    public object CrossProtected() => new Shield();
    public object CrossInternal() => new Package();
    public object CrossFamily() => new Family();
    public object CrossKin() => new Kin();
    public object CrossPublic() => new Open();
}`,
    'Lib/Crate.cs': `namespace Lib;
public class Crate {
    internal class Package {}
    protected class Shield {}
    private protected class Family {}
    protected internal class Kin {}
    public class Open {}
}`,
    'Lib/Lib.csproj': `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup></Project>`,
  });
  it.each(['CrossFamily', 'CrossInternal'])('refuses %s across assemblies', (method) => {
    const caller = `Method:App/Consumer.cs:Derived.${method}#0`;
    expect(calls.targetsOf(caller)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId: caller, detail: 'inaccessible type' }),
    );
  });
  it.each([
    ['CrossProtected', 'Shield'],
    ['CrossKin', 'Kin'],
    ['CrossPublic', 'Open'],
  ])('allows %s', (method, type) => {
    expect(calls.targetsOf(`Method:App/Consumer.cs:Derived.${method}#0`)).toEqual([
      `Class:Lib/Crate.cs:${type}`,
    ]);
  });
});

describe('C# instance constructors of a statically imported type', () => {
  const calls = usePersistedMethodCalls({
    'Types.cs': `namespace Lib;
public class Crate {
  public class Shut { private Shut() {} }
  public class Count { public Count(int n) {} }
  public class Pick { public Pick(string text) {} private Pick(int n) {} }
  public class Optional { public Optional(int n = 7) {} }
  public class Empty { static Empty() {} }
  public class Numbers {
    public Numbers(int i) {}
    public Numbers(long l) {}
  }
}`,
    'Consumer.cs': `using static Lib.Crate;
namespace App;
public class Calls {
  public object PrivateCtor() => new Shut();
  public object Missing() => new Count();
  public object WrongType() => new Count("x");
  public object PrivateOverload() => new Pick(1);
  public object ValidOverload() => new Pick("ok");
  public object OptionalArg() => new Optional();
  public object LongSuffix() => new Numbers(3L);
  public object Implicit() => new Empty();
  public object WrongImplicit() => new Empty(1);
}`,
  });

  it.each([
    ['PrivateCtor', 'inaccessible constructor'],
    ['Missing', 'constructor argument count'],
    ['WrongType', 'constructor argument types'],
    ['PrivateOverload', 'inaccessible constructor'],
    ['WrongImplicit', 'constructor argument count'],
  ])('refuses %s with its cause', (method, detail) => {
    const caller = `Method:Consumer.cs:Calls.${method}#0`;
    expect(calls.targetsOf(caller)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId: caller, reason: 'overload-inapplicable', detail }),
    );
  });

  it.each([
    ['ValidOverload', 'Constructor:Types.cs:Pick.Pick#1~string'],
    ['OptionalArg', 'Constructor:Types.cs:Optional.Optional#1'],
    ['Implicit', 'Class:Types.cs:Empty'],
    ['LongSuffix', 'Constructor:Types.cs:Numbers.Numbers#1~long'],
  ])('selects the instance constructor in %s', (method, target) => {
    expect(calls.targetsOf(`Method:Consumer.cs:Calls.${method}#0`)).toEqual([target]);
  });
});

describe('C# statically imported constructors in their declaring file', () => {
  const calls = usePersistedMethodCalls({
    'Types.cs': `using static Lib.Holder;
namespace Lib {
    public class Holder {
        public class Primary(int n) { public int Value => n; }
        public class Count { public Count(int n) {} }
        public class Many { public Many(int[] values) {} }
        public class Any { public Any(object value) {} }
        public class Pick { public Pick(object value) {} public Pick(int[] values) {} }
    }
}
namespace Client {
    public class Variables {
        public object PrimaryParameter(int n) => new Primary(n);
        public object WrongPrimary() => new Primary("oops");
        public object TypedParameter(int n) => new Count(n);
        public object WrongParameter(string text) => new Count(text);
        public object ArrayMismatch() => new Many(1);
        public object TypedArray(int[] ns) => new Many(ns);
        public object WrongArray(string[] text) => new Many(text);
        public object ArrayAsObject(int[] ns) => new Any(ns);
        public object MatrixAsObject(int[,] ns) => new Any(ns);
        public object ReferenceArrayAsObject(Variables[] vs) => new Any(vs);
        public object ExactArray(int[] ns) => new Pick(ns);
        public object OtherArray(string[] text) => new Pick(text);
    }
}`,
  });
  it.each([
    ['TypedParameter', 'Count'],
    ['PrimaryParameter', 'Primary'],
    ['TypedArray', 'Many'],
    ['ArrayAsObject', 'Any'],
    ['MatrixAsObject', 'Any'],
    ['ReferenceArrayAsObject', 'Any'],
  ])('constructs %s', (method, type) => {
    expect(calls.targetsOf(`Method:Types.cs:Variables.${method}#1`)).toEqual([
      `Constructor:Types.cs:${type}.${type}#1`,
    ]);
  });
  // The array overload wins for int[]; string[] has no conversion to int[] but converts to object.
  it.each([
    ['ExactArray', 'Constructor:Types.cs:Pick.Pick#1~int[]'],
    ['OtherArray', 'Constructor:Types.cs:Pick.Pick#1~object'],
  ])('picks the overload for %s', (method, target) => {
    expect(calls.targetsOf(`Method:Types.cs:Variables.${method}#1`)).toEqual([target]);
  });
  it.each([
    ['WrongPrimary', 0],
    ['WrongParameter', 1],
    ['ArrayMismatch', 0],
    ['WrongArray', 1],
  ])('rejects %s', (method, arity) => {
    const caller = `Method:Types.cs:Variables.${method}#${arity}`;
    expect(calls.targetsOf(caller)).toEqual([]);
    expect(calls.outcomes).toContainEqual(
      expect.objectContaining({ callerId: caller, detail: 'constructor argument types' }),
    );
  });
});
