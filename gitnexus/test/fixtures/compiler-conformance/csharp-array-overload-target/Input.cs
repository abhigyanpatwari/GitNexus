class Viewer
{
    public int Show(System.IComparable[] values) => 1;
    public int Show(int[] values) => 2;
    public int Choose(System.IComparable[] values) => 1;
    public int Choose(object[] values) => 2;
    public int Mix(System.IComparable[] values) => 1;
    public int Mix(System.ICloneable[] values) => 2;

    public int Simple(string[] values) => Show(values);
    public int Current(string[] values) => this.Show(values);
    public int Other(Viewer viewer, string[] values) => viewer.Show(values);
    public int Prefer(string[] values) => Choose(values);
    public int Ambiguous(string[] values) => Mix(values);
    public int MissingReceiver(string[] values) => Viewer.Show(values);
}
