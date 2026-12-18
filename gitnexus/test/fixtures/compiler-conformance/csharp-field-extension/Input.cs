class Entry { public int? Field; }
static class Ext { public static int Field(this Entry value) => 1; }
class User
{
    public int Use(Entry[] v) => v[0].Field();
}
