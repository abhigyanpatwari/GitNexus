struct User { int save() const { return 1; } };
struct Address { int save() const { return 2; } };
template<class T> struct vector {
    T operator[](int) { return {}; }
    Address operator[](int) const { return {}; }
};

int unqualified(vector<User>& xs) { return xs[0].save(); }
int qualifiedElement(vector<const User>& xs) { return xs[0].save(); }
int qualifiedObject(const vector<User>& xs) { return xs[0].save(); }
int suffixQualified(vector<User> const& xs) { return xs[0].save(); }
