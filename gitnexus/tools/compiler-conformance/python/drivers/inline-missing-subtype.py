from unittest import TestCase

raises = TestCase().assertRaises

import case
case.HasHook().dispatch()
with raises(AttributeError):
    case.MissingHook().dispatch()
