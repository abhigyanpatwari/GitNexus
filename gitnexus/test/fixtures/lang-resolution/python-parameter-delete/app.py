class A:
    def mark(self): return 'A'


class B:
    def mark(self): return 'B'


def deleted(p: A):
    p = B()
    del p
    return p.mark()


def initial(p: A):
    del p
    return p.mark()


def restored(p: A):
    p = B()
    del p
    p = A()
    return p.mark()


def sibling(p: A, drop):
    if drop:
        del p
        return 'deleted'
    return p.mark()


if __name__ == '__main__':
    for fn in (deleted, initial):
        try:
            fn(A())
            raise AssertionError('the deleted variable was still bound')
        except UnboundLocalError:
            print(fn.__name__, 'UnboundLocalError')
    assert restored(A()) == 'A'
    assert [sibling(A(), drop) for drop in (False, True)] == ['A', 'deleted']
    print('restored', restored(A()))
    print('sibling', sibling(A(), False), sibling(A(), True))
