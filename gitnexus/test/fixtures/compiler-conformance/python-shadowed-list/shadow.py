import builtins


class User:
    def save(self):
        return 1


class Address:
    def save(self):
        return 2


class Box[T]:
    def __getitem__(self, key: str) -> Address:
        return Address()


def custom(xs: Box[User]):
    return xs["ok"].save()


class list[T]:
    def __getitem__(self, key: int) -> Address:
        return Address()


class List[T]:
    def __getitem__(self, key: int) -> Address:
        return Address()


def local(xs: list[User]):
    return xs[0].save()


def upper(xs: List[User]):
    return xs[0].save()


def qualified(xs: builtins.list[User]):
    return xs[0].save()


class OrderedDict[K, V]:
    def __getitem__(self, key: str) -> Address:
        return Address()


class DefaultDict[K, V](OrderedDict[K, V]):
    pass


def ordered(xs: OrderedDict[str, User]):
    return xs['first'].save()


def inherited(xs: DefaultDict[str, User]):
    return xs['first'].save()
