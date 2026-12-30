class Item { public int Read() => 1; }
interface Left { string this[string key] { get; } }
interface Right { string this[bool key] { get; } }
interface Rows : Left, Right { Item this[int key] { get; } }
class Client
{
    public int Direct(Rows rows) => rows[1].Read();
}
