# CPython oracle for this fixture (python3.13 run.py). A star import that
# exports the imported name as a `def` rebinds it, so helpers.py's setattr runs,
# writes no `close`, and the generator's declared cleanup still runs. Every
# other module keeps builtins.setattr, so its patched generator runs the
# replacement. Those are controls: the star import comes first, comes after the
# call, exports nothing, re-exports the builtin, is redefined to the builtin,
# is not executed, or defines the name only under a condition that is false.
import importlib

REBOUND = {"named", "alias"}
for name in [
    "named",
    "alias",
    "star_first",
    "after_call",
    "not_exported",
    "reexport_assign",
    "reexport_import",
    "redefined",
    "conditional_star",
    "conditional_def",
]:
    patches = importlib.import_module("patches_" + name)
    patches.generator.close()
    rebound = name in REBOUND
    assert hasattr(patches.resource, "helper_ran") is rebound, name
    assert hasattr(patches.resource, "closed") is rebound, name
print("ok")
