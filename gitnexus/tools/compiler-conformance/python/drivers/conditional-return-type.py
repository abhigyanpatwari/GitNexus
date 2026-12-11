from unittest import TestCase

raises = TestCase().assertRaises

import app
app.direct()
for flag in (False, True):
    app.conditional(flag)
    app.reverse_conditional(flag)
    app.class_constructor(flag)
    app.two_factories(flag)
app.or_none()
app.none_or()
app.or_other()
with raises(AttributeError):
    app.and_none()
with raises(AttributeError):
    app.none_and()
