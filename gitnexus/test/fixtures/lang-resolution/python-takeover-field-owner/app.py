class A:
    tag: str = "A.tag"


class B:
    tag: str = "B.tag"


def read_after(p: A):
    p = B()
    return p.tag


def write_after(p: A):
    p = B()
    p.tag = "written"
    return type(p).__name__ + "/" + p.tag


print(read_after(A()), write_after(A()))
