from unittest import TestCase

raises = TestCase().assertRaises

import main
main.caller()
main.outer()
with raises(NameError):
    main.class_boundary_caller()
main.global_class_caller()
main.class_global_boundary()
with raises(NameError):
    main.inverse_class_boundary_caller()
main.class_global_caller()
