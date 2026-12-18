using System;
interface IComparable {}
class Viewer
{
    public int Show(IComparable[] values) => 1;
    public int Display(string[] values) => Show(values);
}
