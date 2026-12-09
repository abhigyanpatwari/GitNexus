from unittest import TestCase

raises = TestCase().assertRaises

with raises(NameError):
    import heritage
