import sys
from pathlib import Path

# Give this project's typing.py the same import precedence as a fresh process.
sys.modules.pop('typing', None)
import app
import typing

assert Path(typing.__file__) == Path(app.__file__).with_name('typing.py')
assert app.Union is typing.Union is tuple
annotation = app.shadowed_typing.__annotations__['x']
assert annotation == tuple[app.A, app.B]
assert app.shadowed_typing(annotation((2, 0, 2))) == 2
