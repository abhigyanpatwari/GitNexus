from unittest import TestCase

raises = TestCase().assertRaises

with raises(TypeError):
    import service
