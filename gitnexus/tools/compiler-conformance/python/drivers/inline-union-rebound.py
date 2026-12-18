import sys
from collections import OrderedDict
from importlib import import_module
from typing import get_type_hints
from drivers.inline_union import assert_container_refusal, assert_union_dispatch, raises
import eager_before

assert eager_before.Union is tuple
assert_union_dispatch(get_type_hints(eager_before.probe)['x'],
                      (eager_before.A, eager_before.B), eager_before.probe, 1)


def assert_failed_import(name, error):
    with raises(error) as failure:
        import_module(name)
    assert name not in sys.modules
    return failure.exception


def check_container(index, container):
    for position in ('before', 'quoted', 'nested'):
        module = import_module(f'{position}_{index}')
        assert module.Union is container
        probe = module.outer() if position == 'nested' else module.probe
        if position == 'quoted':
            assert probe.__annotations__['x'] == 'Union[A, B]'
        assert_container_refusal(get_type_hints(probe)['x'], container, (module.A, module.B), probe)


def check_bad_annotation(index, error):
    assert_failed_import(f'before_{index}', error)
    nested = import_module(f'nested_{index}')
    with raises(error):
        nested.outer()
    quoted = import_module(f'quoted_{index}')
    assert quoted.probe.__annotations__['x'] == 'Union[A, B]'
    with raises(error):
        get_type_hints(quoted.probe)
    # A quoted annotation can fail to resolve while the function remains callable.
    assert quoted.probe(quoted.Decoy()) == 2


for index, container in ((0, tuple), (3, OrderedDict), (6, tuple), (7, tuple),
                         (8, tuple), (10, tuple)):
    check_container(index, container)
for index, error in ((1, TypeError), (2, TypeError), (4, NameError), (9, NameError)):
    check_bad_annotation(index, error)

# The augmented assignment itself fails: CPython rejects bare typing.Union as a type argument.
for position in ('before', 'quoted', 'nested'):
    error = assert_failed_import(position + '_5', TypeError)
    assert 'Plain typing.Union' in str(error), error
