from unittest import TestCase

raises = TestCase().assertRaises

from case import Mixin, Worker
Worker()
Mixin.direct()
with raises(TypeError):
    Worker.dispatch()
with raises(TypeError):
    Mixin.direct_false()
with raises(TypeError):
    Mixin.unicode_false()
with raises(AttributeError):
    Mixin.compound_false()
