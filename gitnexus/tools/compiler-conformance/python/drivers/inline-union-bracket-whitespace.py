from typing import get_type_hints
from drivers.inline_union import assert_container_refusal, assert_union_dispatch
import declined
import probes
from servers import A, B

for name in (
    'compact', 'blank', 'tab', 'qualified_blank', 'qualified_dotted', 'line_break',
    'continuation', 'comment_break', 'nested_optional', 'quoted', 'quoted_qualified',
):
    probe = getattr(probes, 'probe_' + name)
    if name in ('quoted', 'quoted_qualified'):
        assert isinstance(probe.__annotations__['x'], str)
    assert_union_dispatch(
        get_type_hints(probe)['x'], (A, B), probe, 1, nullable=name == 'nested_optional',
    )

assert_container_refusal(get_type_hints(declined.probe_list)['x'], list, (A,), declined.probe_list)
