from unittest import TestCase

raises = TestCase().assertRaises

with raises(ModuleNotFoundError):
    import app.main
