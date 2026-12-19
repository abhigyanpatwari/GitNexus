from unittest import TestCase

raises = TestCase().assertRaises

import aliased, aliased_control, collision, inherit, nested, self_rebound, shadow, spaced, spaced_control
for call in (collision.use_collision, shadow.use_shadowed, aliased.use_aliased_module,
             aliased.use_aliased_name, aliased_control.use_aliased_control, self_rebound.use_eager_rebound,
             inherit.use_inherited, inherit.use_inherited_assigned, inherit.use_base,
             spaced.use_spaced_module, spaced.use_spaced_alias, spaced_control.use_spaced_control):
    call()
nested.keeps()()
with raises(NameError):
    nested.rebinds()
