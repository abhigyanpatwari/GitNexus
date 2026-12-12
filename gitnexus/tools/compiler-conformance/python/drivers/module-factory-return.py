from unittest import TestCase

raises = TestCase().assertRaises

import callers
callers.alias_call()
callers.module_call()
callers.inline_alias()
callers.class_through_alias()
callers.untyped_alias()
callers.untyped_inline()
callers.untyped_named()
with raises(AttributeError):
    callers.shadowed_namespace()
