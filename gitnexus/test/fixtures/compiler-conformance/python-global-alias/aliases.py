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


def assign_number(source: Plain):
    global number
    number = source


assign_number(42)
try:
    number.marker()
except AttributeError:
    pass


# A nested function, lambda or class body that yields does not make the installer a generator.
def install_beside_generator(source: Plain):
    global beside_generator
    beside_generator = source

    def helper():
        yield 1


def install_beside_lambda(source: Plain):
    global beside_lambda
    beside_lambda = source
    callback = lambda: (yield)


def install_beside_class(source: Plain):
    global beside_class
    beside_class = source

    class Inner:
        def generate(self):
            yield


install_beside_generator(Plain())
install_beside_lambda(Plain())
install_beside_class(Plain())
assert beside_generator.marker() == 'plain'
assert beside_lambda.marker() == 'plain'
assert beside_class.marker() == 'plain'


# A yield evaluated by the installer itself (a default, a base class or the body)
# makes the call create a generator, so the body never runs.
def install_by_yield(source: Plain):
    global by_yield
    by_yield = source
    yield


def install_by_default(source: Plain):
    global by_default
    by_default = source

    def helper(value=(yield)):
        pass


def install_by_base(source: Plain):
    global by_base
    by_base = source

    class Inner((yield)):
        pass


install_by_yield(Plain())
install_by_default(Plain())
install_by_base(Plain())
try:
    by_yield.marker()
except NameError:
    pass
try:
    by_default.marker()
except NameError:
    pass
try:
    by_base.marker()
except NameError:
    pass
