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
