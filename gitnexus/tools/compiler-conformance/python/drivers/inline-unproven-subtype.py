from unittest import TestCase

raises = TestCase().assertRaises

import worker
worker.Concrete().dispatch()
with raises(TypeError):
    worker.AbstractWorker()
with raises(TypeError):
    worker.Receiverless().dispatch()
