from unittest import TestCase

raises = TestCase().assertRaises

import caller_dotted, caller_single
caller_dotted.clean_dotted()
caller_single.clean_single()
for call in (caller_dotted.param_shadow_dotted, caller_single.param_shadow_single):
    with raises(AttributeError):
        call(object())
for call in (caller_dotted.local_shadow_dotted, caller_single.local_shadow_single):
    with raises(AttributeError):
        call()
