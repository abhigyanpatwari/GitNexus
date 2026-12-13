using static Lib.Types;
public class Limits {
 public const long Direct = 1U;
 public const long Cast = (uint)1;
 public const long Max = (uint)4_294_967_295U;
 public const long Checked = checked((uint)0);
 public const long Wrapped = ((uint)3);
 public const long Grouped = (1U);
}
namespace Lib { public class Types {
 public class Take {
   public Take(object item) { }
   public Take(ulong item) { }
 }
}}
public class Calls {
 public Take A() => new Take(Limits.Direct);
 public Take B() => new Take(Limits.Cast);
 public Take C() => new Take(Limits.Max);
 public Take D() => new Take(Limits.Checked);
 public Take E() => new Take(Limits.Wrapped);
 public Take F() => new Take(Limits.Grouped);
}
