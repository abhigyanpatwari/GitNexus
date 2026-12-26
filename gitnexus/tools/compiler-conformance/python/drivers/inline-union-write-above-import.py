from importlib import import_module
from typing import get_type_hints
from drivers.inline_union import assert_container_refusal, restore_typing_union

for name in ('module_write', 'helper_write'):
    with restore_typing_union():
        module = import_module(name)
        assert module.Union is module.typing.Union is tuple
    probe = module.probe_named
    assert_container_refusal(get_type_hints(probe)['x'], tuple, (module.A, module.B), probe)
