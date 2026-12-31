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


# The annotation describes the installed value only while nothing rebinds the parameter
# before the assignment or the global after it.
class Resets(Plain):
    def __iadd__(self, other):
        return None


def identity(value):
    return value


def install_after_docstring(source: Plain):
    """Installs the alias."""
    global after_docstring
    after_docstring = source


def install_after_walrus(source: Plain):
    global after_walrus
    (source := None)
    after_walrus = source


def install_after_nested_walrus(source: Plain):
    global after_nested_walrus
    identity(source := None)
    after_nested_walrus = source


def install_after_augmented(source: Resets):
    global after_augmented
    source += 1
    after_augmented = source


def install_after_assignment(source: Plain):
    global after_assignment
    source = None
    after_assignment = source


def install_then_reassign(source: Plain):
    global then_reassigned
    then_reassigned = source
    then_reassigned = None


install_after_docstring(Plain())
install_after_walrus(Plain())
install_after_nested_walrus(Plain())
install_after_augmented(Resets())
install_after_assignment(Plain())
install_then_reassign(Plain())
assert after_docstring.marker() == 'plain'
try:
    after_walrus.marker()
except AttributeError:
    pass
try:
    after_nested_walrus.marker()
except AttributeError:
    pass
try:
    after_augmented.marker()
except AttributeError:
    pass
try:
    after_assignment.marker()
except AttributeError:
    pass
try:
    then_reassigned.marker()
except AttributeError:
    pass
