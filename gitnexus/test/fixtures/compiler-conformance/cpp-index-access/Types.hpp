struct User;

namespace B {
class Box {
    operator int() const;
public:
    int rightOutOfLine(User* xs, Box key);
};
}

namespace A {
struct Box {
    operator int() const;
};
}
