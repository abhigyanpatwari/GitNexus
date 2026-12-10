class Service:
    def marker(self):
        return "ok"

    def accept(self, ｎame):
        return ｎame


def required(value):
    return value


instance = Service()
assert Service.marker(instance) == "ok"
assert Service().accept(nａme="keyword") == "keyword"
assert required("argument") == "argument"

try:
    Service.marker()
except TypeError:
    pass
else:
    assert False, "an unbound method needs its receiver"

try:
    Service().marker(1)
except TypeError:
    pass
else:
    assert False, "a bound marker accepts no arguments"

try:
    Service().accept(other="unexpected")
except TypeError:
    pass
else:
    assert False, "unknown keyword accepted"

try:
    required()
except TypeError:
    pass
else:
    assert False, "missing argument accepted"

assert Service.marker(self=instance) == "ok"

try:
    instance.marker(self=instance)
except TypeError:
    pass
else:
    assert False, "an instance already supplies self"
