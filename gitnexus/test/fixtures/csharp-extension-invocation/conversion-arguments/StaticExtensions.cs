namespace Shop.Extensions;
public static class StaticExtensions {
    public static int Visible(this R receiver, params int[] values) => values?.Length ?? 0;
}
