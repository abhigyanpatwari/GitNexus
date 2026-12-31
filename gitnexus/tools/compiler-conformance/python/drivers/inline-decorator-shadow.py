from unittest import TestCase

raises = TestCase().assertRaises

from case import Mixin
for call in (Mixin.bare, Mixin.abstract_alias, Mixin.qualified, Mixin.annotated):
    with raises(TypeError):
        call()
