from unittest import TestCase

raises = TestCase().assertRaises

import annotations, config, defaults, reads, shadows
config.read_annotated_here()
reads.compare(1)
reads.boolean(False)
reads.return_value()
reads.assign_value()
reads.read_annotated_import()
with raises(NameError):
    reads.positional()
with raises(NameError):
    reads.keyword()
reads.Reader().read_method()
c = reads.Collision()
c.sibling_writer()
c.read_module()
c.read_member()
c.enclosing()()
defaults.module_default()
defaults.typed_default()
defaults.Defaults().method_default()
defaults.outer_default()()
shadows.parameter_shadow(5)
shadows.local_shadow()
shadows.comprehension_shadow()
shadows.closure_shadow(5)()
annotations.annotated()
