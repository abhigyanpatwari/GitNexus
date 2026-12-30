class A:
    def go(self):
        return "A"


class B:
    def go(self):
        return "B"


class RebuiltInMethod:
    def __init__(self):
        self.x = A()

    def swap(self):
        self.x = B()

    def use(self):
        return self.x.go()


class RebuiltInBranch:
    def __init__(self, flag):
        self.x = A()
        if flag:
            self.x = B()

    def use(self):
        return self.x.go()


class RebuiltFromParameter:
    def __init__(self, a: A):
        self.x = a

    def swap(self, b: B):
        self.x = b

    def use(self):
        return self.x.go()


class ClearedToNone:
    def __init__(self):
        self.x = A()

    def close(self):
        self.x = None

    def use(self):
        return self.x.go()


class RebuiltSameClass:
    def __init__(self):
        self.x = A()

    def reset(self):
        self.x = A()

    def use(self):
        return self.x.go()


class Annotated:
    def __init__(self):
        self.x: A = A()

    def use(self):
        return self.x.go()
