from unittest import TestCase

raises = TestCase().assertRaises

from app import process_chain
from explicit_chain import process_address

with raises(AttributeError):
    process_chain()
assert process_address()
