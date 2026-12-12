public static class Rejected {
    public static void WrongActionName(Named d) => d.Put(arg1: 7);
    public static int WrongFuncName(Named d) => d.Get(arg1: 5);
}
