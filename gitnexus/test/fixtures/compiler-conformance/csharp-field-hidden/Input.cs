class Base { public int Field() => 3; }
class Entry : Base { public new int? Field; }
class User
{
    public int Use(Entry[] v) => v[0].Field();
}
