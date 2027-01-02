// Only one of the declarations can supply the default.
template <class T = int> void fill(T *value);
template <class U> void fill(U *value) {}

template <class T = int> requires(sizeof(T) > 1) void check(T value);
template <class U> requires(sizeof(U) > 1) void check(U value) {}

void pointerParameter(int *value) { fill(value); }
void constrainedParameter() { check(1); }
