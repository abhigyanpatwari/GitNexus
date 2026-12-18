from unittest import TestCase

raises = TestCase().assertRaises

import app
from types import SimpleNamespace

app.callable_left(app.run_else)
app.logical_or(None)
app.logical_or(app.run_then)
for flag in (False, True):
    app.ternary(flag)
    app.and_or(flag)
app.comparison_branch(SimpleNamespace(kind=None), app.run_else)
with raises(TypeError):
    app.comparison_branch(SimpleNamespace(kind=app.Handlers.run), app.run_else)
machine = app.Machine()
machine.state = machine.run
machine.self_comparison()
machine.bare_comparison(machine.run)
machine.state = None
with raises(TypeError):
    machine.self_comparison()
with raises(TypeError):
    machine.bare_comparison(machine.run)
