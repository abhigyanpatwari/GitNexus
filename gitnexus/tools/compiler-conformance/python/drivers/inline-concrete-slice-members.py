import Views as v


def raises(error, operation):
    try:
        operation()
    except error:
        return
    raise AssertionError(operation.__name__)


raises(AttributeError, v.slice_field)
raises(AttributeError, v.slice_method)
raises(AttributeError, v.repeated_slice)
raises(TypeError, v.invalid_after_slice)
raises(ValueError, v.bad_stride)
raises(TypeError, v.bad_bound)
assert v.slice_builtin() == 0
assert v.slice_then_element() == 73
assert v.reverse_slice() == 73
