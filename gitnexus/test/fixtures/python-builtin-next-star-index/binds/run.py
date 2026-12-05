# CPython oracle (python3.13 run.py). The star import rebinds next to a Decoy factory, so the generator never starts.
import inspect

import patches

assert type(patches.value).__name__ == "Decoy"
assert inspect.getgeneratorstate(patches.generator) == inspect.GEN_CREATED
print("ok")
