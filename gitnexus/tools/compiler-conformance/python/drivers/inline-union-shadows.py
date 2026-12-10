from importlib import import_module
from typing import Union, get_type_hints
from drivers.inline_union import (
    assert_container_refusal, assert_union_dispatch, restore_typing_union,
)
import case_0, case_1, case_2, case_3, case_4, case_5

box = case_0.Box()
case_0.helper(box)
assert box.Union is tuple
case_1.helper()
assert case_2.K.typing.Union is tuple
case_3.outer()
assert case_4.helper(box) is box
assert case_5.helper() is list

for module in (case_0, case_1, case_2, case_3, case_4, case_5):
    assert module.typing.Union is module.Union is Union
    for probe in (module.probe_attr, module.probe_named):
        assert_union_dispatch(get_type_hints(probe)['x'], (module.A, module.B), probe, 1)

for name in ('case_6', 'case_7'):
    with restore_typing_union():
        module = import_module(name)
        assert module.typing.Union is tuple
        assert module.Union is Union
    arms = (module.A, module.B)
    assert_union_dispatch(get_type_hints(module.probe_named)['x'], arms, module.probe_named, 1)
    assert_container_refusal(get_type_hints(module.probe_attr)['x'], tuple, arms, module.probe_attr)
