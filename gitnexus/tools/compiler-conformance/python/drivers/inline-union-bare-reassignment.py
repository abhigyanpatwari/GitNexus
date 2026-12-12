from typing import get_type_hints
from drivers.inline_union import assert_union_dispatch
import app

assert app.Union is app.Replacement
assert_union_dispatch(get_type_hints(app.before)['x'], (app.A, app.B), app.before, 'Base.step')
annotation = get_type_hints(app.after)['x']
assert annotation is app.Other
assert app.after(annotation()) == 'Other.step'
