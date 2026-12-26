from pathlib import Path
import sys

root = Path(sys.path[0])
sys.path[:0] = [str(root / 'src')]
from unittest import TestCase

raises = TestCase().assertRaises

import app, imports_app
for instance in (app.ParamRootCollision(app.Factory()), app.ModuleRootCollision()):
    with raises(AttributeError):
        instance.run()
app.PlainMethodCallControl(app.Factory()).run()
# The rejected Registry.get() leaves the preceding, genuine field assignment on
# an explicitly allocated object; exercise the original run site on that state.
partial = app.DoubleAssign.__new__(app.DoubleAssign)
with raises(TypeError):
    partial.__init__()
partial.run()
app.Registry().get()
app.SingleAssign().run()
imports_app.ImportedBareConstructor().run()
imports_app.module_level_dotted_local()
