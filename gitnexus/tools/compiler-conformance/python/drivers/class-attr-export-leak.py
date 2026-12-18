from unittest import TestCase

raises = TestCase().assertRaises

from app import use_class_attr, use_helper
use_helper()
with raises(AttributeError):
    use_class_attr()
