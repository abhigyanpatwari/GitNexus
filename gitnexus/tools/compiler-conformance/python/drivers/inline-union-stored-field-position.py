from importlib import import_module
from typing import get_type_hints
from drivers.inline_union import (
    assert_container_refusal, assert_union_dispatch, restore_typing_union,
)
from servers import A, B


def check_field(position, write_time):
    with restore_typing_union():
        module = import_module(position + '_' + write_time)
        rebound = module.Union if position == 'named' else module.typing.Union
        assert rebound is tuple
    declaration = module.Holder if position == 'body' else module.Holder.__init__
    annotation = get_type_hints(declaration)['s']

    def call(value):
        return module.Holder(value).go()

    if write_time == 'after':
        assert_union_dispatch(annotation, (A, B), call, 1)
    else:
        assert_container_refusal(annotation, tuple, (A, B), call)


for position in ('param', 'body', 'named'):
    for write_time in ('before', 'after'):
        check_field(position, write_time)
