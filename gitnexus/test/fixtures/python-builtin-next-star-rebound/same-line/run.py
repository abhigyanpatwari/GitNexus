# Negative fixture, CPython oracle (python3.13 run.py): the star import rebinds
# the name imported from builtins, so the patched instance is a Decoy made by
# helpers and owner_Rebound's generator never even started.
import inspect

import patches

assert type(patches.value).__name__ == "Decoy"
assert inspect.getgeneratorstate(patches.generator) == inspect.GEN_CREATED
print("ok")
