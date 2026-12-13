import { describe, expect, it } from '../../../support/fixtures.js';
import { usePersistedMethodCalls } from '../../support/persisted-method-calls.js';

describe('C# constructor initializers and accessibility across assemblies', () => {
  const calls = usePersistedMethodCalls(
    {
      'Lib/Types.cs': `using static Lib.Shelf;
namespace Lib;
public static class Shelf {
  public class Base {
    public string Tag { get; }
    protected Base(int value) { Tag = "protected(int)"; }
    protected Base(string value) { Tag = "protected(string)"; }
    public static Base Own() => new Base(1);
  }
  public abstract class AbstractBase { protected AbstractBase(int value) {} }
  public class Family { private protected Family() {} }
  public class Kin { protected internal Kin() {} }
  public class AssemblyOnly { internal AssemblyOnly() {} }
  public class GenericBase<T> {
    protected GenericBase(T value) {}
    protected GenericBase(string value) {}
  }
  public record Paper;
  public class Chain {
    public string Tag { get; }
    private Chain(int value) { Tag = "this(int)"; }
    private Chain(string value) { Tag = "this(string)"; }
    public Chain() : this("s") {}
  }
}`,
      'Lib/Local.cs': `using static Lib.Shelf;
namespace Lib;
public class Local : Base { public Local(int x) : base(x) {} }
public class LocalFamily : Family { public LocalFamily() : base() {} }
public class LocalKin : Kin { public LocalKin() : base() {} }
public class LocalInternal : AssemblyOnly { public LocalInternal() : base() {} }
public class Sibling {
  public object NewKin() => new Kin();
  public object NewInternal() => new AssemblyOnly();
}`,
      'App/Remote.cs': `using static Lib.Shelf;
namespace App;
public class Remote : Base { public Remote(string x) : base(x) {} }
public class Container { public class Nested : Base { public Nested() : base(4) {} } }
public class AbstractChild : AbstractBase { public AbstractChild() : base(4) {} }
public class RemoteKin : Kin { public RemoteKin() : base() {} }
public class Qualified : Lib.Shelf.Base { public Qualified() : base("s") {} }
public class Shadow : Base {
  public class Base { public Base(string value) {} }
  public Shadow() : base("s") {}
}
public sealed record Duplicated : Paper { public Duplicated(Duplicated src) : base(src) {} }
public class Primary(int x) : Base(x);`,
      'Lib/Bad.cs': `using static Lib.Shelf;
namespace Lib;
public class BadLocal : Base {
  public BadLocal() : base(0) {}
  public object NewBase() => new Base(1);
  public object NestedNew() => new Base("s");
}
public class BadFamily : Family {
  public BadFamily() : base() {}
  public object NewFamily() => new Family();
}
public class Stranger { public object NewFamily() => new Family(); }
public static class Cycles {
  public class Self { public Self(int x) : this(x) {} }
  public class Loop { public Loop() : this(1) {} public Loop(int x) : this() {} }
}`,
      'App/Bad.cs': `using static Lib.Shelf;
namespace App;
public class BadRemote : Base {
  public BadRemote() : base("s") {}
  public object NewBase() => new Base(1);
}
public class BadKin : Kin {
  public BadKin() : base() {}
  public object NewKin() => new Kin();
}
public class BadCrossFamily : Family { public BadCrossFamily() : base() {} }
public class BadCrossInternal : AssemblyOnly { public BadCrossInternal() : base() {} }
public class WrongValue : Base { public WrongValue() : base(true) {} }
public class Stranger { public object NewInternal() => new AssemblyOnly(); }
public class CopyOutside { public object NewPaper(Paper paper) => new Paper(paper); }
public class FieldInit : Base {
  private int field = 1;
  public FieldInit() : base(field) {}
}`,
      'App/Primary.cs': `namespace Plain;
public class BaseWithOverload {
  protected BaseWithOverload(int value) {}
  protected BaseWithOverload(string value) {}
}
public class Positional(int x) : BaseWithOverload(x);
public record RBase(int z);
public record RChild(int z) : RBase(z);
public class DefaultOnly {}`,
      'App/Implicit.cs': `namespace Plain;
public class Implicit { public Implicit() : base() {} }
public class WrongImplicit { public WrongImplicit() : base(1) {} }`,
      'App/BadPrimary.cs': `namespace Plain;
public class BadPrimary(int x) : DefaultOnly(x);`,
      'App/SplitBase.cs': `using static Lib.Shelf;
namespace App;
public partial class Split : Base {}
public partial class GenericSplit : GenericBase<int> {}`,
      'App/SplitCtor.cs': `namespace App;
public interface IMarker {}
public partial class Split : IMarker { public Split(int value) : base(value) {} }
public partial class GenericSplit { public GenericSplit(int value) : base(value) {} }`,
      'App/App.csproj': `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup><ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup></Project>`,
      'Lib/Lib.csproj': `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup></Project>`,
    },
    ['Method', 'Constructor'],
  );

  it.each([
    ['Constructor:Lib/Local.cs:Local.Local#1', 'Base.Base#1~int'],
    ['Constructor:App/Remote.cs:Remote.Remote#1', 'Base.Base#1~string'],
    ['Constructor:App/Remote.cs:Nested.Nested#0', 'Base.Base#1~int'],
    ['Constructor:App/Remote.cs:AbstractChild.AbstractChild#0', 'AbstractBase.AbstractBase#1'],
    ['Constructor:Lib/Types.cs:Chain.Chain#0', 'Chain.Chain#1~string'],
    ['Constructor:Lib/Local.cs:LocalFamily.LocalFamily#0', 'Family.Family#0'],
    ['Constructor:Lib/Local.cs:LocalKin.LocalKin#0', 'Kin.Kin#0'],
    ['Constructor:Lib/Local.cs:LocalInternal.LocalInternal#0', 'AssemblyOnly.AssemblyOnly#0'],
    ['Constructor:App/Remote.cs:RemoteKin.RemoteKin#0', 'Kin.Kin#0'],
    ['Constructor:App/Remote.cs:Qualified.Qualified#0', 'Base.Base#1~string'],
    ['Constructor:App/Remote.cs:Shadow.Shadow#0', 'Base.Base#1~string'],
    ['Constructor:App/Remote.cs:Primary.Primary#1', 'Base.Base#1~int'],
    ['Constructor:App/SplitCtor.cs:Split.Split#1', 'Base.Base#1~int'],
    ['Constructor:App/SplitCtor.cs:GenericSplit.GenericSplit#1', 'GenericBase.GenericBase#1~T'],
    ['Method:Lib/Types.cs:Base.Own#0', 'Base.Base#1~int'],
    ['Method:Lib/Local.cs:Sibling.NewKin#0', 'Kin.Kin#0'],
    ['Method:Lib/Local.cs:Sibling.NewInternal#0', 'AssemblyOnly.AssemblyOnly#0'],
  ])('links %s to the compiler-selected constructor', (caller, constructor) => {
    expect(calls.targetsOf(caller)).toEqual(['Constructor:Lib/Types.cs:' + constructor]);
  });

  it('links the derived copy initializer to the implicit protected record constructor', () => {
    expect(calls.targetsOf('Constructor:App/Remote.cs:Duplicated.Duplicated#1')).toEqual([
      'Record:Lib/Types.cs:Paper',
    ]);
  });

  it.each([
    ['Positional.Positional#1', 'BaseWithOverload.BaseWithOverload#1~int'],
    ['RChild.RChild#1', 'RBase.RBase#1'],
  ])('links a primary base list without a static directive in %s', (caller, target) => {
    expect(calls.targetsOf('Constructor:App/Primary.cs:' + caller)).toEqual([
      'Constructor:App/Primary.cs:' + target,
    ]);
  });

  it.each([
    ['Constructor:App/BadPrimary.cs:BadPrimary.BadPrimary#1', 'constructor argument count'],
    [
      'Constructor:App/Bad.cs:FieldInit.FieldInit#0',
      'instance member unavailable in constructor initializer',
    ],
    ['Constructor:Lib/Bad.cs:Self.Self#1', 'recursive constructor initializer'],
    ['Constructor:Lib/Bad.cs:Loop.Loop#0', 'recursive constructor initializer'],
    ['Constructor:Lib/Bad.cs:Loop.Loop#1', 'recursive constructor initializer'],
    ['Method:App/Bad.cs:CopyOutside.NewPaper#1', 'inaccessible constructor'],
    ['Method:App/Bad.cs:BadRemote.NewBase#0', 'inaccessible constructor'],
    ['Method:App/Bad.cs:BadKin.NewKin#0', 'inaccessible constructor'],
    ['Method:Lib/Bad.cs:BadLocal.NewBase#0', 'inaccessible constructor'],
    ['Method:Lib/Bad.cs:BadLocal.NestedNew#0', 'inaccessible constructor'],
    ['Method:Lib/Bad.cs:BadFamily.NewFamily#0', 'inaccessible constructor'],
    ['Method:Lib/Bad.cs:Stranger.NewFamily#0', 'inaccessible constructor'],
    ['Constructor:App/Bad.cs:BadCrossFamily.BadCrossFamily#0', 'inaccessible constructor'],
    ['Constructor:App/Bad.cs:BadCrossInternal.BadCrossInternal#0', 'inaccessible constructor'],
    ['Constructor:App/Bad.cs:WrongValue.WrongValue#0', 'constructor argument types'],
    ['Method:App/Bad.cs:Stranger.NewInternal#0', 'inaccessible constructor'],
    [
      'Constructor:App/Implicit.cs:Implicit.Implicit#0',
      'implicit base constructor has no source definition',
    ],
    ['Constructor:App/Implicit.cs:WrongImplicit.WrongImplicit#0', 'constructor argument count'],
  ])('records why %s cannot call the constructor', (callerId, detail) => {
    expect(calls.targetsOf(callerId)).toEqual([]);
    expect(calls.outcomes).toContainEqual(expect.objectContaining({ callerId, detail }));
  });

  it('distinguishes a known empty base overload set from an unavailable source constructor', () => {
    for (const [name, complete] of [
      ['WrongImplicit', true],
      ['Implicit', false],
    ] as const) {
      expect(calls.outcomes).toContainEqual(
        expect.objectContaining({
          callerId: `Constructor:App/Implicit.cs:${name}.${name}#0`,
          candidateIds: [],
          candidateSetComplete: complete,
        }),
      );
    }
  });
});
