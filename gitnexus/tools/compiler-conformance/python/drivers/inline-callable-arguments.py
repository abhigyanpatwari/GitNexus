from unittest import TestCase

raises = TestCase().assertRaises

import callbacks, noncallables
callbacks.aliased([])
callbacks.Consumer().pass_method([])
noncallables.parameter(len, [])
noncallables.local([])
for call in (callbacks.outer, noncallables.class_value, noncallables.constant_value):
    with raises(NameError):
        call()
with raises(ModuleNotFoundError):
    import depends
