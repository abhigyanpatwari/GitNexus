from earlier import Earlier


class Holder:
    def __init__(self, dep: "Later"):
        self.built = Later()
        self.annotated: Later = Later()
        self.param = dep
        self.earlier = Earlier()

    def use_built(self):
        return self.built.ping()

    def use_annotated(self):
        return self.annotated.ping()

    def use_param(self):
        return self.param.ping()

    def use_earlier(self):
        return self.earlier.pong()


class Shadowed:
    def __init__(self):
        self.built = Later()

    def use_shadowed(self):
        return self.built.ping()

    class Later:
        def ping(self):
            return 2


class Later:
    def ping(self):
        return 1
