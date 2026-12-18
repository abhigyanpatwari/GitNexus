import views as v

for operation in (v.wrong_field, v.wrong_result, v.wrong_map):
    try:
        operation()
    except TypeError:
        continue
    raise AssertionError(operation.__name__)

for operation in (v.good_result, v.good_custom, v.good_shadow):
    assert operation() == 'User.save', operation.__name__
