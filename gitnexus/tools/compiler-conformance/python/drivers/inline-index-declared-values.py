import views as v

for operation in (
    v.wrong_function, v.wrong_enum, v.wrong_qualified, v.wrong_aliased, v.wrong_constructed,
):
    try:
        operation()
    except TypeError:
        continue
    raise AssertionError(operation.__name__)

for operation in (
    v.good_function, v.good_enum, v.good_qualified_integer, v.good_rebound,
    v.good_constructed, v.good_mutation,
):
    assert operation() == 'User.save', operation.__name__
