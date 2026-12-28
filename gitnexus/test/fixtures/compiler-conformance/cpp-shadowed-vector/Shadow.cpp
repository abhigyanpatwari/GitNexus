struct User { int save() const { return 1; } };
struct Address { int save() const { return 2; } };
template<class T> struct vector {
    constexpr Address operator[](int) const { return {}; }
    User operator[](long) const { return {}; }
};
struct People { vector<User> entries; };

int shadow(const vector<User>& xs) { return xs[0].save(); }
int otherKey(vector<User> xs) { return xs[0L].save(); }
int byField(const People& people) { return people.entries[0].save(); }
int computed(vector<User> xs, int i) { return xs[i + 1].save(); }
int reversed(vector<User> xs, int i) { return xs[1 + i].save(); }
