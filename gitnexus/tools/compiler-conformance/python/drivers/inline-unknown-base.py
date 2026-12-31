from unittest import TestCase

raises = TestCase().assertRaises

import sys
from types import ModuleType

# The external dependency is allowed to supply a hook or leave it to the next
# MRO entry. Execute the unchanged project code with each dependency.
external = ModuleType('external')
sys.modules['external'] = external


class ProvidesHook:
    def hook(self):
        return 'external'


for parent in (ProvidesHook, type('Empty', (), {})):
    external.Parent = parent
    sys.modules.pop('case', None)
    import case
    case.DirectWorker().dispatch()
    if hasattr(case.Worker, 'hook'):
        case.Worker().dispatch()
    else:
        with raises(AttributeError):
            case.Worker().dispatch()
