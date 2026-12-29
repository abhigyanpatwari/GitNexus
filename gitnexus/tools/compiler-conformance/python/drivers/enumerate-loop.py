from unittest import TestCase

raises = TestCase().assertRaises

import app
from user import User
user = User('x')
with raises(ValueError):
    app.process_users({'x': user})
app.process_nested_tuple({'x': user})
app.process_parenthesized_tuple([user])
