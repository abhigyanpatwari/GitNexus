from unittest import TestCase

raises = TestCase().assertRaises

import app
app.construct()
app.visible_on_leaf()
app.root_member()
app.nested_member()
app.renamed_member()
with raises(AttributeError):
    app.hidden_on_package()
