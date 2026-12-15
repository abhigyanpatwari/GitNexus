int count(int n, ...) { return n; }
int empty(void) { return count(0); }
int mixed(void) { return count(2, 1, "two"); }
int nested(void) { return count(1, count(0)); }
