from unittest import TestCase

raises = TestCase().assertRaises

import app, all_star, bare_star, module_rebinding, module_rebinding_reverse
from types import SimpleNamespace
for call in (app.module_definition, app.imported_export, app.transitive_export, app.imported_class,
             app.assigned_exports, app.imported_exports, app.transitive_blocked_exports, app.local_exports,
             app.cyclic_export, app.sibling_package, app.sibling_namespace_package,
             app.root_named_module_alias, app.root_named_package_alias,
             app.namespace_rebound, app.named_rebound_reverse, app.compatible_imports,
             app.duplicate_imports, bare_star.via_star, module_rebinding_reverse.module_rebound_reverse,
             all_star.star_public, all_star.star_private, all_star.star_imported, all_star.star_first,
             all_star.star_second, all_star.star_computed, all_star.star_extend_call, all_star.star_conditional):
    call()
for call, error in ((app.module_value, TypeError), (app.private_export, AttributeError),
                    (app.named_shadow, AttributeError), (app.unresolved_shadow, ModuleNotFoundError),
                    (app.different_package, AttributeError), (app.root_named_module_shadow, AttributeError),
                    (app.root_named_package_shadow, AttributeError), (app.root_named_module_path, AttributeError),
                    (app.root_named_package_path, AttributeError), (app.named_rebound, AttributeError),
                    (app.ClassOnly().class_only, NameError), (module_rebinding.module_rebound, AttributeError),
                    (all_star.star_unlisted, NameError)):
    with raises(error):
        call()
app.WithModule().module_visible()
with raises(AttributeError):
    app.WithModule().parameter_shadow(SimpleNamespace())
app.conditional_rebound(True)
with raises(AttributeError):
    app.conditional_rebound(False)
for flag in (False, True):
    app.conditional_namespaces(flag)
app.enclosing()().closure_visible()
