class Aliased:
    def close(self):
        self.closed = True


class Namespaced:
    def close(self):
        self.closed = True


class Copied:
    def close(self):
        self.closed = True


class Walrus:
    def close(self):
        self.closed = True


class Untouched:
    def close(self):
        self.closed = True
