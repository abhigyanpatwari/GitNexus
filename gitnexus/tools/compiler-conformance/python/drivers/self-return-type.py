from unittest import TestCase

raises = TestCase().assertRaises

import app
app.use_instance()
app.use_qualified()
app.use_quoted()
app.use_classmethod()
app.use_chain()
with raises(AttributeError):
    app.use_outside_class()
