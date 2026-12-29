class Callable:
    @property
    def member(self):
        return self

    def __call__(self, value):
        return value


class NonCallable:
    @property
    def member(self):
        return 42

    def __call__(self):
        return False


class Rebound:
    @property
    def member(self):
        self = 0
        return self

    def __call__(self):
        return False


def check_instance(value: Callable):
    assert value.member is value
    assert value.member('ok') == 'ok'
    try:
        value.member()
    except TypeError:
        pass
    else:
        assert False, 'the returned callable requires an argument'


def check_other(value: NonCallable):
    try:
        value.member()
    except TypeError:
        pass
    else:
        assert False, 'the getter returns an integer'


def check_rebound(value: Rebound):
    try:
        value.member()
    except TypeError:
        pass
    else:
        assert False, 'the getter rebinds its receiver'


check_instance(Callable())
check_other(NonCallable())
check_rebound(Rebound())
try:
    Callable.member('unbound')
except TypeError:
    pass
else:
    assert False, 'accessing property through its class yields the descriptor'


class Parent:
    @property
    def member(self):
        return self

    def __call__(self):
        return True


class Child(Parent):
    @property
    def member(self):
        return 42


def check_subclass(value: Parent):
    try:
        value.member()
    except TypeError:
        pass
    else:
        assert False, 'the subclass property returns an integer'


check_subclass(Child())


class Inherits(Callable):
    pass


def check_inherited(value: Inherits):
    assert value.member('inherited') == 'inherited'


check_inherited(Inherits())
assert Parent().member() is True
