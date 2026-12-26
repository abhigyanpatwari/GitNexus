import contextlib
import inspect
import itertools
import app


class Once:
    def __init__(self):
        self.used = False

    def __bool__(self):
        if self.used:
            return False
        self.used = True
        return True


def options(name, annotation):
    if annotation is bool:
        return [False, True]
    if annotation is int:
        return [1, 2]
    if annotation == list[int]:
        return [[], [0, 1]]
    if annotation == list[app.PUser]:
        return [[], [app.PUser(), app.PUser()]]
    if name == 'managers':
        return [[contextlib.suppress]]
    if annotation is inspect.Parameter.empty:
        return [[], [app.PUser()]]
    return [annotation()]


for name, fn in inspect.getmembers(app, inspect.isfunction):
    if fn.__module__ != app.__name__:
        continue
    params = inspect.signature(fn).parameters
    for args in itertools.product(*(options(k, p.annotation) for k, p in params.items())):
        values = dict(zip(params, args))
        if name.startswith("while_"):
            flag = 'd' if 'd' in values else 'c'
            if values.get(flag):
                values[flag] = Once()
        if name == "reassign_calls" and not values["c"]:
            # Both conditional expressions deliberately produce None.
            try:
                fn(**values)
            except AttributeError as error:
                assert error.obj is None and error.name == 'before'
            else:
                raise AssertionError("attempting to use None must fail")
        else:
            fn(**values)


def failing(error):
    address = app.Address()
    address.failure = error
    return address


for operation in (app.branch_except, app.except_finally, app.try_body_except,
                  app.try_body_else, app.except_arm_returns_finally):
    operation(failing(ValueError()))

app.branch_except(failing(KeyError()))
app.except_arm_breaks_finally(failing(ValueError()), [0])
try:
    app.except_arm_raises(failing(ValueError()))
except ValueError:
    pass
else:
    raise AssertionError("the handler must re-raise")

for handler in (app.except_group, app.except_group_first_of_three):
    errors = [ValueError(), KeyError()]
    if handler is app.except_group_first_of_three:
        errors.append(OSError())
    handler(failing(ExceptionGroup("joint", errors)))
    handler(failing(KeyError()))
    if handler is app.except_group_first_of_three:
        handler(failing(OSError()))

app.except_group_arm_raises_finally(failing(KeyError()), False)
try:
    app.except_group_arm_raises_finally(failing(ExceptionGroup("joint", [ValueError(), KeyError()])), True)
except ExceptionGroup as error:
    assert len(error.exceptions) == 1 and isinstance(error.exceptions[0], ValueError)
else:
    raise AssertionError("only the ValueError subgroup should remain")

first = app.Address()
first.again = True
app.while_condition_back_edge(first)
