class Named:
    def close(self):
        self.closed = True


class Alias:
    def close(self):
        self.closed = True


class StarFirst:
    def close(self):
        self.closed = True


class AfterCall:
    def close(self):
        self.closed = True


class NotExported:
    def close(self):
        self.closed = True


class ReexportAssign:
    def close(self):
        self.closed = True


class ReexportImport:
    def close(self):
        self.closed = True


class Redefined:
    def close(self):
        self.closed = True


class ConditionalStar:
    def close(self):
        self.closed = True


class ConditionalDef:
    def close(self):
        self.closed = True
