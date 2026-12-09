from unittest import TestCase

raises = TestCase().assertRaises

from drivers.project_statements import load_after_error
# Only WrappedGetter depends on the deliberately missing @custom.
case = load_after_error('case', 'WrappedGetter', NameError)
case.Standard().abstract()
case.Standard().overridden()
case.Setter().value = 1
del case.Deleter().entry
with raises(TypeError):
    case.ReboundProperty.rebound(1)
