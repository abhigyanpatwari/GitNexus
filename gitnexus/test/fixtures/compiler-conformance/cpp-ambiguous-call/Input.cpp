int choose(int x) { return x; }
int choose(long x) { return 2; }
int valid() { return choose(1L); }
int ambiguous() { return choose(1.5); }
