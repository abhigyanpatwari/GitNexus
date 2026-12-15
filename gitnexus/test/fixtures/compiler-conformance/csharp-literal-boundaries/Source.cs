enum Zero { Empty = 0 }
class Box { public Box(Zero value) {} }
class Use {
    Box DoubleZero() => new Box((decimal)5e-29d);
    Box FloatZero() => new Box((decimal)4.9999997e-29f);
    Box FloatNonzero() => new Box((decimal)5e-29f);
    Box DoubleNonzero() => new Box((decimal)6e-29d);
}
