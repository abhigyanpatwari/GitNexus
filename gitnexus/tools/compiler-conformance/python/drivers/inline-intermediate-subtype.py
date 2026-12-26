from unittest import TestCase

raises = TestCase().assertRaises

import worker
worker.Impl().dispatch()
with raises(AttributeError):
    worker.Base().dispatch()
