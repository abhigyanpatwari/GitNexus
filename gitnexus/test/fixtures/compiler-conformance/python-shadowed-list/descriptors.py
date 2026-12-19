from shadow import Address, User


class list[T]:
    @staticmethod
    def __getitem__(key: int) -> Address:
        return Address()


class List[T]:
    @classmethod
    def __getitem__(cls, key: int) -> Address:
        return Address()


def static_key(xs: list[User]):
    return xs[0].save()


def class_key(xs: List[User]):
    return xs[0].save()


class OrderedDict[K, V]:
    @staticmethod
    def __getitem__(unexpected, key: int) -> Address:
        raise AssertionError


def wrong_arity(xs: OrderedDict[str, User]):
    return xs[0].save()
