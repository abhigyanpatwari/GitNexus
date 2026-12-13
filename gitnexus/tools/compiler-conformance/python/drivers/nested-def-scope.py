from unittest import TestCase

raises = TestCase().assertRaises

import function_local, module_import, unbound
import method_function_local, method_module_import, method_unbound
for module in (function_local, module_import, unbound):
    module.outer()
function_local.caller()
module_import.caller()
method_function_local.method_function_caller()
method_module_import.method_module_caller()
with raises(NameError):
    unbound.caller()
with raises(NameError):
    method_unbound.method_unbound_caller()
