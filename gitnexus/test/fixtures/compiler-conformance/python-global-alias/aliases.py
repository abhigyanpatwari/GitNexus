class Plain:
    def marker(self):
        return 'plain'


class Named:
    def marker(self):
        return 'named'


def assign(source: Plain):
    global assigned
    assigned = source


def capture(source: Named):
    global captured
    (captured := source)


assign(Plain())
capture(Named())
assert assigned.marker() == 'plain'
assert captured.marker() == 'named'
