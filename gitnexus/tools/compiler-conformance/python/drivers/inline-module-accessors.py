from unittest import TestCase

raises = TestCase().assertRaises

from pkg import classes, conditional, control, decoy, imported, rejected, shadows, unsupported, user
for call in (user.caller, user.caller_via_local, user.spaced_caller, control.direct_caller,
             imported.imported_direct, imported.imported_local, shadows.local_name,
             conditional.sequential, conditional.suppressed_assignment, classes.existing):
    call()
shadows.parameter(lambda: decoy)
for call, error in ((shadows.before_assignment, UnboundLocalError), (shadows.reassigned, AttributeError),
                    (shadows.deleted, UnboundLocalError), (shadows.sibling, NameError),
                    (shadows.later_local, UnboundLocalError), (shadows.two_assignments, AttributeError),
                    (shadows.only_sibling_accessor, NameError),
                    (rejected.rejected_callers, AttributeError), (rejected.builtin_member_collision, AttributeError)):
    with raises(error):
        call()
with raises(AttributeError) as missing_target:
    rejected.asynchronous()
assert missing_target.exception.name == 'target'
missing_target.exception.obj.close()
rejected.positive_external()
rejected.ordinary_export()
for flag in (False, True):
    unsupported.flag = flag
    conditional.conditional_modules(flag)
    if flag:
        conditional.conditional_builtin(flag)
        unsupported.unsupported_direct()
        unsupported.unsupported_local()
        unsupported.property_only()
    else:
        for call in (conditional.conditional_builtin,):
            with raises(AttributeError):
                call(flag)
        for call in (unsupported.unsupported_direct, unsupported.unsupported_local, unsupported.property_only):
            with raises(AttributeError):
                call()
