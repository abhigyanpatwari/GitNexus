from unittest import TestCase

raises = TestCase().assertRaises

import app
from contextlib import nullcontext
from members import Bare, Base, Callable, Child, Deleter, Setter, Sub
from negatives import Gen, Klass, Maybe, Rebound

app.read_inherited_field(Child())
app.read_setter(Setter())
app.read_deleter(Deleter())
with raises(AttributeError):
    app.read_method(Bare())
app.call_property(Callable())
app.call_unbound()
app.assign_unbound()
app.typed_class(Base)
app.assign_annotated()
app.call_bound(Sub())
app.call_grouped()
app.different_arities()
for call in (app.extra_argument, app.missing_argument, app.wrong_keyword, app.assigned_extra_argument):
    with raises(TypeError):
        call()
Base.unbound_in_classmethod()
app.use_chain()
app.use_variable()
app.use_subclass()
with raises(AttributeError):
    app.use_negatives()
# The second statement in use_negatives raises. Check the other negative
# receiver values independently without changing the source program.
assert Maybe().step(0) is None
assert not hasattr(Gen().step(), 'finish')
with raises(TypeError):
    Klass.step().finish()
assert Rebound().alias(nullcontext(None)) is None
with raises(UnboundLocalError):
    Rebound().gone()
