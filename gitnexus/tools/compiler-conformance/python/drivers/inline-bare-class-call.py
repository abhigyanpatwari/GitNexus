from unittest import TestCase

raises = TestCase().assertRaises

import aliased, conditional, core, errors, inherit, later, models, module_level, qualified, shadow, star_shadow
for call in (aliased.make_aliased, conditional.make_codec, core.use_helper, core.make_plain,
             core.make_point, inherit.make_child, later.make_later, later.make_nested, models.build_local,
             qualified.make_qualified, shadow.make_shadowed, errors.Factory.create):
    call()
with raises(errors.MyError):
    errors.fail_local()
with raises(ValueError):
    errors.fail_builtin()
with raises(TypeError):
    star_shadow.make_star_shadowed()
