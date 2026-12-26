static int mark(int x) { return x + 1; }
int left(int x) { /* 🦉 */ return mark(x) + mark(3); }
