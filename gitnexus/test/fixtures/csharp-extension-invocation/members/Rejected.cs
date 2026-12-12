namespace Members
{
    public class Rejected
    {
        public void OutsideEvent(First d) => d.Signal();
        public void StaticInstance(First d) => d.Shared();
        public void WrongDelegate(First d) => d.Stay(7);
    }
}

public class OutsideOverloadExtensions
{
    public string WithoutOverloadImport(Members.Overloads d) => d.Choose(1);
}
