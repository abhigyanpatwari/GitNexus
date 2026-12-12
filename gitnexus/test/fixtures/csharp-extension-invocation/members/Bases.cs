using System;

namespace Members
{
    public class Widget { }
    public class Base
    {
        public Action Stay = () => Console.WriteLine("Base.Stay");
        public Action Go { get; } = () => Console.WriteLine("Base.Go");
        public void Method(int n) => Console.WriteLine("Base.Method");
        private Action Secret = () => Console.WriteLine("Base.Secret");
        protected Action Family = () => Console.WriteLine("Base.Family");
        public static Action Shared = () => Console.WriteLine("Base.Shared");
        public event Action Signal = () => Console.WriteLine("Base.Signal");
        public void Raise(Base b) => b.Signal();
    }
    public partial class First : Base { }
    public partial class Second { public new int Go; }
    public partial class Both : Base { public new const int Go = 1; }
    public partial class Generic<T> : Base { }
    public partial class Outer
    {
        public partial class Nested : Base { }
        public void InNested(Nested d) => d.Go();
    }
    public partial struct Item : IItem { }
    public interface IItem { void Explicit(); }
}
