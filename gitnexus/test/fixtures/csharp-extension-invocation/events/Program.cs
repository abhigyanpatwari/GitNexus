using System;
public class Base {
  public event Action Fire = () => Console.WriteLine("Base.Fire");
  public class Inner { public static void Run(Base b) => b.Fire(); }
  public event Action Custom { add {} remove {} }
  // Deliberate CS0079 control for an event with explicit accessors.
  public static void InCustom(Base b) => b.Custom();
}
class Program { static void Main() => Base.Inner.Run(new Base()); }
