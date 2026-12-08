import { describe, expect, it } from 'vitest';
import { usePersistedMethodCalls } from '../../helpers/persisted-method-calls.js';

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
    ['Derived.Inherited', []],
  ])('%s', (caller, targets) => {
    expect(calls.targetsOf(`Method:Game/Painter.cs:${caller}#0`)).toEqual(targets);
  });
});
