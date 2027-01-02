class Repo:
    def save(self):
        return "repo"


class Other:
    def run(self):
        return "run"


def make() -> Repo:
    return Repo()


def tuple_target():
    a, b = Repo(), Other()
    a.save()
    return b.run()


def paren_target():
    (a, b) = (Repo(), Other())
    a.save()
    return b.run()


def list_target():
    [a, b] = [Repo(), Other()]
    a.save()
    return b.run()


def call_target():
    a, b = make(), Other()
    a.save()
    return b.run()


def three_target():
    a, b, c = Other(), Repo(), Other()
    a.run()
    b.save()
    return c.run()


def split_target():
    a, b = (Repo(),
            Other())
    a.save()
    return b.run()


def commented_target():
    a, b = (Repo(),  # first result
            Other())
    a.save()
    return b.run()
