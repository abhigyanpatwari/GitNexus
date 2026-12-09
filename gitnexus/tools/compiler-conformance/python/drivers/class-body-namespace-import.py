from unittest import TestCase

raises = TestCase().assertRaises

from app import A
with raises(NameError):
    A().use()
