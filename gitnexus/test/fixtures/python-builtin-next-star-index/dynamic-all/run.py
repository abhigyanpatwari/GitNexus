# CPython oracle (python3.13 run.py). A computed __all__ exports next, so the generator never starts. The index cannot read it.
import inspect

import patches

assert type(patches.value).__name__ == "Decoy"
assert inspect.getgeneratorstate(patches.generator) == inspect.GEN_CREATED
print("ok")
