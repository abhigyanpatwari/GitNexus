using static Lib.Types;
public class Limits {
 public const long Zero = -0U;
 public const long Negative = -1U;
 public const long Minimum = -4_294_967_295U;
 public const long Hex = -0xFFFF_FFFFU;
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
 public Take Zero() => new Take(Limits.Zero);
 public Take Negative() => new Take(Limits.Negative);
 public Take Minimum() => new Take(Limits.Minimum);
 public Take Hex() => new Take(Limits.Hex);
 public Take A() => new Take(Limits.Direct);
 public Take B() => new Take(Limits.Cast);
 public Take C() => new Take(Limits.Max);
 public Take D() => new Take(Limits.Checked);
 public Take E() => new Take(Limits.Wrapped);
 public Take F() => new Take(Limits.Grouped);
}
