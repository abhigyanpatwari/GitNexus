class A:
    def mark(self): return 'A'


class B:
    def mark(self): return 'B'


class Ignore:
    def __enter__(self): pass
    def __exit__(self, *exc): return True


class Propagate:
    def __enter__(self): pass
    def __exit__(self, *exc): return False


def may_raise(flag):
    if flag: raise ValueError()


def manager(p: A, flag):
    with Ignore():
        may_raise(flag)
        p = B()
    return p.mark()


def manager_value(p: A, ctx, flag):
    with ctx:
        may_raise(flag)
        p = B()
    return p.mark()


def manager_propagates(p: A, flag):
    with Propagate():
        may_raise(flag)
        p = B()
    return p.mark()


class Fallible:
    def __init__(self, flag): may_raise(flag)
    def mark(self): return 'Fallible'


def manager_ctor(p: A, flag):
    with Ignore():
        p = Fallible(flag)
    return p.mark()


def manager_after_store(p: A, flag):
    with Ignore():
        p = B()
        may_raise(flag)
    return p.mark()


if __name__ == '__main__':
    cases = (
        (manager, [(False,), (True,)], ['B', 'A']),
        (manager_value, [(Ignore(), False), (Ignore(), True)], ['B', 'A']),
        (manager_propagates, [(False,)], ['B']),
        (manager_ctor, [(False,), (True,)], ['Fallible', 'A']),
        (manager_after_store, [(False,), (True,)], ['B', 'B']),
    )
    for function, inputs, expected in cases:
        actual = [function(A(), *args) for args in inputs]
        assert actual == expected, (function.__name__, actual, expected)
        print(function.__name__, actual)
    try:
        manager_propagates(A(), True)
    except ValueError:
        print('manager_propagates raised ValueError')
    else:
        raise AssertionError('manager swallowed ValueError')
