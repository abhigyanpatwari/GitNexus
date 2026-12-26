static int mark(int x) { return x - 1; }
int right(int x) { return mark(mark(x)); }
