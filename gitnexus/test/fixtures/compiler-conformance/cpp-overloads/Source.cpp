int pick(int x) { return x + 1; }
int pick(double x) { return 2; }
int sameLine() { /* π */ return pick(2) + pick(2.25) + pick(3); }
int typed(double x) { return pick(x); }
